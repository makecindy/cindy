import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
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
import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { formatRemoteError, humanizeRemoteError } from '@/device-link/remoteStatus';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
} from '@/device-link/selfHostedRelayRouting';
import { useDeviceManagement } from '@/device-link/useDeviceManagement';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
} from '@/session/agentCapabilitiesCache';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { automationsPresentationLocalizer } from './automationsLocalizer';
import {
  applyScheduleDesktopNotificationCapability,
  applyTimingPatchToSchedule,
  automationItemKey,
  type AutomationHostTarget,
  type HostedAutomationItem,
  type PendingAutomationStatuses,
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

function normalizeSingleSchedule(raw: unknown): RemoteSchedule | null {
  const normalized = normalizeScheduleList(raw ? [raw] : [])[0];
  if (!normalized) return null;
  if (!normalized.summaryOnly) return normalized;
  const full = { ...normalized };
  delete full.summaryOnly;
  return full;
}

const SCHEDULE_SUMMARY_FIELDS = [
  'executionMode', 'source', 'projectConfigId', 'kind', 'cronExpr', 'timezone',
  'recurring', 'manual', 'intervalMs', 'agentKind', 'workspaceKind', 'workingDir', 'targetSessionId',
  'persistentSession', 'silentWhenIdle', 'createdAt', 'updatedAt', 'lastFiredAt', 'lastFinishedAt',
  'nextFireAt', 'expireAt',
] as const satisfies readonly (keyof RemoteSchedule)[];

function toScheduleSummary(schedule: RemoteSchedule): RemoteSchedule {
  const listed = SCHEDULE_SUMMARY_FIELDS.filter((field) => schedule[field] !== undefined);
  return {
    ...Object.fromEntries(listed.map((field) => [field, schedule[field]])),
    id: schedule.id,
    name: schedule.name,
    status: schedule.status,
    summaryOnly: true,
  };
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
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const initialOwnerRef = useRef<MobileAuthOwnerGeneration | null>(null);
  if (initialOwnerRef.current === null) {
    initialOwnerRef.current = getMobileAuthOwner();
  }
  const initialCacheRef = useRef<AutomationsMemoryCache | null | undefined>(undefined);
  if (initialCacheRef.current === undefined) {
    initialCacheRef.current = readAutomationsMemoryCache(initialOwnerRef.current, relayKey, relayGeneration);
  }
  const initialDetailRunsRef = useRef<AutomationsDetailAndRunsCache | null | undefined>(undefined);
  if (initialDetailRunsRef.current === undefined) {
    initialDetailRunsRef.current = readDetailRunsCache(initialOwnerRef.current, relayKey, relayGeneration);
  }
  const cachedTargetsRef = useRef<AutomationHostTarget[]>(
    initialCacheRef.current?.targets ?? [],
  );

  const targets = useMemo<AutomationHostTarget[]>(() => {
    const directoryPendingOrFailed = devicesState.loading || Boolean(devicesState.error);
    const useCachedTargets =
      directoryPendingOrFailed &&
      devicesState.devices.length === 0 &&
      cachedTargetsRef.current.length > 0;
    if (useCachedTargets) {
      return cachedTargetsRef.current.map((target) => {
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
      cachedTargetsRef.current = next;
    }
    return next;
  }, [
    devicesState.devices,
    devicesState.error,
    devicesState.loading,
    getPresenceAvailability,
    presenceVersion,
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

  const [byDevice, setByDevice] = useState<Record<string, DeviceAutomationsState>>(() =>
    initialCacheRef.current ? snapshotByDeviceForCache(initialCacheRef.current.byDevice) : {},
  );
  const [detailByKey, setDetailByKey] = useState<Record<string, AutomationDetailState>>(() =>
    initialDetailRunsRef.current ? { ...initialDetailRunsRef.current.details } : {},
  );
  const [refreshing, setRefreshing] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingStatuses, setPendingStatuses] = useState<PendingAutomationStatuses>(() => new Map());
  const togglingKeysRef = useRef(new Set<string>());
  const [runsByKey, setRunsByKey] = useState<Record<string, AutomationRunsState>>(() =>
    initialDetailRunsRef.current ? { ...initialDetailRunsRef.current.runs } : {},
  );

  const ownerRef = useRef(getMobileAuthOwner());
  const relayScopeRef = useRef({ relayKey, relayGeneration });
  relayScopeRef.current = { relayKey, relayGeneration };
  const mountedRef = useRef(true);
  const deviceLoadGenRef = useRef(new Map<string, number>());
  const inFlightDeviceLoadsRef = useRef(new Set<string>());
  const pendingSilentReloadRef = useRef(new Set<string>());
  const eventDebounceTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const lastListEventVersionRef = useRef(new Map<string, number>());
  const detailLoadGenRef = useRef(new Map<string, number>());
  const inFlightDetailRef = useRef(new Map<string, Promise<RemoteSchedule | null>>());
  const runsLimitByKeyRef = useRef(new Map<string, number>());
  const runsLoadGenRef = useRef(new Map<string, number>());
  const inFlightLoadMoreKeysRef = useRef(new Set<string>());
  const inFlightRunNowKeysRef = useRef(new Set<string>());
  const deviceItemsCacheRef = useRef(new Map<string, CachedDeviceItemsEntry>());
  const fetchedEpochByDeviceRef = useRef(new Map<string, number>());
  const topicSubscriptionsRef = useRef(new Map<string, () => void>());
  const prevRunningKeysRef = useRef<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const subs = topicSubscriptionsRef.current;
    return () => {
      for (const stop of subs.values()) {
        stop();
      }
      subs.clear();
    };
  }, [auth.accountGeneration, subscribe, unsubscribe]);

  useEffect(() => {
    ownerRef.current = getMobileAuthOwner();
    mountedRef.current = true;
    const debounceTimers = eventDebounceTimersRef.current;
    const inFlightDeviceLoads = inFlightDeviceLoadsRef.current;
    const pendingSilentReloads = pendingSilentReloadRef.current;
    const inFlightDetails = inFlightDetailRef.current;
    const inFlightLoadMoreKeys = inFlightLoadMoreKeysRef.current;
    const fetchedEpochs = fetchedEpochByDeviceRef.current;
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
    };
  }, [auth.accountGeneration]);

  useEffect(() => {
    const owner = ownerRef.current;
    const { relayKey: currentRelayKey, relayGeneration: currentRelayGen } = relayScopeRef.current;
    const hydrated = readAutomationsMemoryCache(owner, currentRelayKey, currentRelayGen);
    if (!hydrated) return;
    if (cachedTargetsRef.current.length === 0 && hydrated.targets.length > 0) {
      cachedTargetsRef.current = hydrated.targets;
    }
    setByDevice((prev) => {
      if (Object.keys(prev).length > 0) return prev;
      const snap = snapshotByDeviceForCache(hydrated.byDevice);
      return Object.keys(snap).length > 0 ? snap : prev;
    });
  }, [cacheVersion]);

  useEffect(() => {
    const owner = ownerRef.current;
    const { relayKey: currentRelayKey, relayGeneration: currentRelayGen } = relayScopeRef.current;
    if ((devicesState.loading || Boolean(devicesState.error)) && targets.length === 0) return;
    const cachedByDevice = snapshotByDeviceForCache(byDevice);
    syncAutomationsMemoryCache(owner, currentRelayKey, currentRelayGen, targets, cachedByDevice);
  }, [byDevice, devicesState.error, devicesState.loading, targets]);

  useEffect(() => {
    const owner = ownerRef.current;
    const { relayKey: currentRelayKey, relayGeneration: currentRelayGen } = relayScopeRef.current;
    if (Object.keys(detailByKey).length === 0 && Object.keys(runsByKey).length === 0) return;
    writeDetailRunsCache(owner, currentRelayKey, currentRelayGen, {
      details: detailByKey,
      runs: runsByKey,
    });
  }, [detailByKey, runsByKey]);

  const isCurrent = useCallback(
    () => mountedRef.current && isMobileAuthOwnerCurrent(ownerRef.current),
    [],
  );

  const makeTransport = useCallback(
    (deviceId: string) =>
      createMobileMakerTransport({
        deviceId,
        invoke,
        isCurrent,
      }),
    [invoke, isCurrent],
  );

  const setKeyBusy = useCallback((key: string, busy: boolean) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const loadDeviceSchedules = useCallback(
    async (
      deviceId: string,
      opts: { silent?: boolean; coalesce?: boolean; showSyncing?: boolean } = {},
    ) => {
      const pendingTimer = eventDebounceTimersRef.current.get(deviceId);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        eventDebounceTimersRef.current.delete(deviceId);
      }

      if (opts.coalesce && inFlightDeviceLoadsRef.current.has(deviceId)) {
        pendingSilentReloadRef.current.add(deviceId);
        return;
      }

      const nextGen = (deviceLoadGenRef.current.get(deviceId) ?? 0) + 1;
      deviceLoadGenRef.current.set(deviceId, nextGen);
      inFlightDeviceLoadsRef.current.add(deviceId);

      const exposeLoading = !opts.silent || Boolean(opts.showSyncing);
      if (exposeLoading) {
        setByDevice((prev) => ({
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
          await openLink(deviceId);
          const maker = makeTransport(deviceId);
          return maker.schedule.list(undefined, { summaryOnly: true });
        }, {
          maxAttempts: 3,
          shouldRetry: () => isCurrent() && deviceLoadGenRef.current.get(deviceId) === nextGen,
        });
        if (!isCurrent() || deviceLoadGenRef.current.get(deviceId) !== nextGen) return;
        const schedules = normalizeScheduleList(raw);
        setByDevice((prev) => ({
          ...prev,
          [deviceId]: {
            schedules,
            loading: false,
            loadedOnce: true,
            error: null,
          },
        }));
      } catch (err) {
        if (!isCurrent() || deviceLoadGenRef.current.get(deviceId) !== nextGen) return;
        fetchedEpochByDeviceRef.current.delete(deviceId);
        setByDevice((prev) => ({
          ...prev,
          [deviceId]: {
            schedules: prev[deviceId]?.schedules ?? [],
            loading: false,
            loadedOnce: prev[deviceId]?.loadedOnce ?? false,
            error: formatRemoteError(err),
          },
        }));
      } finally {
        if (deviceLoadGenRef.current.get(deviceId) === nextGen) {
          inFlightDeviceLoadsRef.current.delete(deviceId);
          if (pendingSilentReloadRef.current.delete(deviceId) && isCurrent()) {
            void loadDeviceSchedules(deviceId, { silent: true, coalesce: true });
          }
        }
      }
    },
    [isCurrent, makeTransport, openLink],
  );

  const scheduleDebouncedDeviceReload = useCallback(
    (deviceId: string) => {
      if (inFlightDeviceLoadsRef.current.has(deviceId)) {
        pendingSilentReloadRef.current.add(deviceId);
        return;
      }
      if (eventDebounceTimersRef.current.has(deviceId)) return;
      const timer = setTimeout(() => {
        eventDebounceTimersRef.current.delete(deviceId);
        if (!isCurrent()) return;
        void loadDeviceSchedules(deviceId, { silent: true, coalesce: true });
      }, EVENT_LIST_REFRESH_DEBOUNCE_MS);
      eventDebounceTimersRef.current.set(deviceId, timer);
    },
    [isCurrent, loadDeviceSchedules],
  );

  useEffect(() => {
    const subs = topicSubscriptionsRef.current;
    if (!focused) {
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
  }, [focused, targetSignature, subscribe, unsubscribe]);

  useEffect(() => {
    if (!focused) {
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
    setByDevice((prev) => {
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
  }, [focused, targetSignature, connectionEpoch]);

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
  }, [focused, listEventKey, scheduleDebouncedDeviceReload, targets]);

  const refresh = useCallback(
    async (targetDeviceId?: string) => {
      setRefreshing(true);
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
        if (isCurrent()) setRefreshing(false);
      }
    },
    [devicesState, isCurrent, loadDeviceSchedules, targets],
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
      const key = automationItemKey(deviceId, scheduleId);
      const existingPromise = inFlightDetailRef.current.get(key);
      if (existingPromise && !opts.force) {
        return existingPromise;
      }

      const nextGen = (detailLoadGenRef.current.get(key) ?? 0) + 1;
      detailLoadGenRef.current.set(key, nextGen);

      if (!opts.silent) {
        setDetailByKey((prev) =>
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
          if (!isCurrent() || detailLoadGenRef.current.get(key) !== nextGen) return null;
          const maker = makeTransport(deviceId);
          const raw = await maker.schedule.get(scheduleId);
          if (!isCurrent() || detailLoadGenRef.current.get(key) !== nextGen) return null;
          const schedule = normalizeSingleSchedule(raw);
          setDetailByKey((prev) =>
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
          if (!isCurrent() || detailLoadGenRef.current.get(key) !== nextGen) return null;
          setDetailByKey((prev) =>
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
          if (detailLoadGenRef.current.get(key) === nextGen) {
            inFlightDetailRef.current.delete(key);
          }
        }
      })();

      inFlightDetailRef.current.set(key, task);
      return task;
    },
    [isCurrent, makeTransport, openLink],
  );

  const updateDeviceSchedules = useCallback(
    (deviceId: string, update: (schedules: RemoteSchedule[]) => RemoteSchedule[]) => {
      setByDevice((prev) => {
        const current = prev[deviceId] ?? { schedules: [], loading: false, loadedOnce: false, error: null };
        return { ...prev, [deviceId]: { ...current, schedules: update(current.schedules) } };
      });
    },
    [],
  );

  const cacheFullSchedule = useCallback((deviceId: string, raw: unknown, options?: { updateList?: boolean }) => {
    const normalized = normalizeSingleSchedule(raw);
    if (!normalized) return;
    const key = automationItemKey(deviceId, normalized.id);
    setDetailByKey((prev) =>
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
    if (!options?.updateList) return;
    const summary = toScheduleSummary(normalized);
    updateDeviceSchedules(deviceId, (schedules) => {
      const index = schedules.findIndex((schedule) => schedule.id === summary.id);
      return index < 0 ? [...schedules, summary] : schedules.map((schedule, at) => (at === index ? summary : schedule));
    });
  }, [updateDeviceSchedules]);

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
      const key = automationItemKey(deviceId, scheduleId);
      const resolvedLimit = Math.min(
        MAX_RUNS_LIMIT,
        opts.limit ?? runsLimitByKeyRef.current.get(key) ?? INITIAL_RUNS_LIMIT,
      );
      runsLimitByKeyRef.current.set(key, resolvedLimit);

      const nextGen = (runsLoadGenRef.current.get(key) ?? 0) + 1;
      runsLoadGenRef.current.set(key, nextGen);

      if (opts.append) {
        setRunsByKey((prev) =>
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
        setRunsByKey((prev) =>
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
        if (!isCurrent() || runsLoadGenRef.current.get(key) !== nextGen) return;
        const maker = makeTransport(deviceId);
        const raw = await maker.schedule.listRuns(scheduleId, resolvedLimit);
        if (!isCurrent() || runsLoadGenRef.current.get(key) !== nextGen) return;
        const runs = normalizeScheduleRuns(raw);
        const hasMore = runs.length >= resolvedLimit && resolvedLimit < MAX_RUNS_LIMIT;
        setRunsByKey((prev) =>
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
        if (!isCurrent() || runsLoadGenRef.current.get(key) !== nextGen) return;
        setRunsByKey((prev) =>
          upsertBoundedRecord(
            prev,
            key,
            {
              runs: prev[key]?.runs ?? [],
              loading: false,
              loadingMore: false,
              error: humanizeRemoteError(err),
              limit: resolvedLimit,
              hasMore: prev[key]?.hasMore ?? false,
            },
            MAX_CACHED_RUN_HISTORIES,
          ),
        );
      }
    },
    [isCurrent, makeTransport, openLink],
  );

  const loadMoreRuns = useCallback(
    async (deviceId: string, scheduleId: string) => {
      const key = automationItemKey(deviceId, scheduleId);
      if (inFlightLoadMoreKeysRef.current.has(key)) return;
      const currentLimit = runsLimitByKeyRef.current.get(key) ?? INITIAL_RUNS_LIMIT;
      if (currentLimit >= MAX_RUNS_LIMIT) return;
      inFlightLoadMoreKeysRef.current.add(key);
      const nextLimit = Math.min(MAX_RUNS_LIMIT, currentLimit + RUNS_PAGE_STEP);
      try {
        await loadRuns(deviceId, scheduleId, { limit: nextLimit, append: true });
      } finally {
        inFlightLoadMoreKeysRef.current.delete(key);
      }
    },
    [loadRuns],
  );

  const toggleStatus = useCallback(
    async (
      item: HostedAutomationItem,
      nextActive: boolean,
      opts: { confirmed?: boolean } = {},
    ): Promise<PauseToggleResult> => {
      const { deviceId, schedule } = item;
      const key = item.key;
      if (togglingKeysRef.current.has(key)) return { status: 'done' };
      togglingKeysRef.current.add(key);
      setPendingStatuses((prev) => new Map(prev).set(key, nextActive ? 'active' : 'paused'));
      try {
        await openLink(deviceId);
        if (!isCurrent()) return { status: 'done' };
        const maker = makeTransport(deviceId);
        if (!nextActive && !opts.confirmed) {
          const inflightRaw = await maker.schedule.getInflightCount(schedule.id).catch(() => 0);
          if (!isCurrent()) return { status: 'done' };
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
        if (isCurrent()) {
          cacheFullSchedule(deviceId, updated);
          await loadDeviceSchedules(deviceId, { silent: true });
        }
        return { status: 'done' };
      } finally {
        togglingKeysRef.current.delete(key);
        if (isCurrent()) {
          setPendingStatuses((prev) => {
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        }
      }
    },
    [cacheFullSchedule, isCurrent, loadDeviceSchedules, makeTransport, openLink],
  );

  const runNow = useCallback(
    async (item: HostedAutomationItem): Promise<'unconfirmed' | void> => {
      const { deviceId, schedule } = item;
      const key = item.key;
      const pending = inFlightRunNowKeysRef.current;
      if (pending.has(key)) return;
      pending.add(key);
      setKeyBusy(key, true);
      try {
        await openLink(deviceId);
        if (!isCurrent()) return;
        const maker = makeTransport(deviceId);
        try {
          await maker.schedule.runNow(schedule.id);
        } catch (error) {
          if (!isCurrent()) return;
          if (isTransientRemoteError(error) || /TIMEOUT|TIMED OUT|DEVICE_UNRESPONSIVE|PEER_RESET|NETWORK_ERROR/i.test(formatRemoteError(error))) {
            void loadDeviceSchedules(deviceId, { silent: true });
            void loadRuns(deviceId, schedule.id);
            return 'unconfirmed';
          }
          throw error;
        }
        if (isCurrent()) {
          await Promise.all([
            loadDeviceSchedules(deviceId, { silent: true }),
            loadRuns(deviceId, schedule.id, { silent: true }),
          ]);
        }
      } finally {
        pending.delete(key);
        if (isCurrent()) setKeyBusy(key, false);
      }
    },
    [isCurrent, loadDeviceSchedules, loadRuns, makeTransport, openLink, setKeyBusy],
  );

  const previewDelete = useCallback(
    async (item: HostedAutomationItem): Promise<AutomationDeletePreviewResult> => {
      const target = buildScheduleDeleteTarget(item.schedule);
      await openLink(item.deviceId);
      const maker = makeTransport(item.deviceId);
      const [runsRaw, inflightRaw] = await Promise.all([
        maker.schedule.listRuns(item.schedule.id, DELETE_PREVIEW_RUN_LIMIT).catch(() => []),
        maker.schedule.getInflightCount(item.schedule.id).catch(() => 0),
      ]);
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
    [makeTransport, openLink],
  );

  const deleteAutomation = useCallback(
    async (item: HostedAutomationItem): Promise<void> => {
      const target = buildScheduleDeleteTarget(item.schedule);
      const key = item.key;
      setKeyBusy(key, true);
      try {
        await openLink(item.deviceId);
        if (!isCurrent()) return;
        const maker = makeTransport(item.deviceId);
        if (isProjectAutomationSchedule(target) && target.workingDir && target.projectConfigId) {
          await maker.projectAutomation.removeSchedule({
            workingDir: target.workingDir,
            id: target.projectConfigId,
          });
        } else {
          await maker.schedule.delete(target.id);
        }
        if (isCurrent()) {
          setDetailByKey((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            deleteDetailRunsCacheKey(key);
            return next;
          });
          updateDeviceSchedules(item.deviceId, (schedules) =>
            schedules.filter((schedule) => schedule.id !== item.schedule.id));
          void loadDeviceSchedules(item.deviceId, { silent: true });
        }
      } finally {
        if (isCurrent()) setKeyBusy(key, false);
      }
    },
    [isCurrent, loadDeviceSchedules, makeTransport, openLink, setKeyBusy, updateDeviceSchedules],
  );

  const resolveScheduleDesktopNotificationSupport = useCallback(
    async (
      deviceId: string,
      payload: RemoteScheduleWriteInput,
    ): Promise<boolean | undefined> => {
      const toBuiltinAgent = (kind?: string): 'claude-code' | 'codex' | 'pi' | null => {
        if (kind === 'claude-code' || kind === 'cc') return 'claude-code';
        if (kind === 'codex') return 'codex';
        if (kind === 'pi') return 'pi';
        return null;
      };
      const preferred = toBuiltinAgent(payload.modelAgentKind) ?? toBuiltinAgent(payload.agentKind);
      const builtins = ['claude-code', 'codex', 'pi'] as const;
      const candidates = preferred
        ? [preferred, ...builtins.filter((kind) => kind !== preferred)]
        : [...builtins];
      for (const agentKind of candidates) {
        const cacheKey = buildAgentCapabilitiesCacheKey(deviceId, agentKind);
        const cached = getCachedAgentCapabilities(cacheKey);
        if (cached && isAgentCapabilitiesFresh(cacheKey)) {
          return cached.supportsScheduleDesktopNotification;
        }
      }
      const fatalCodes = new Set([
        'DEVICE_OFFLINE',
        'NOT_CONNECTED',
        'TRANSPORT_CLOSED',
        'SOCKET_CLOSED',
        'PEER_RESET',
        'ACCESS_REVOKED',
        'REMOTE_DISABLED',
        'LINK_NOT_OPEN',
        'PERMISSION_DENIED',
      ]);
      const isFatalProbeError = (error: unknown): boolean => {
        const directCode =
          error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code
            : null;
        if (directCode && fatalCodes.has(directCode)) return true;
        const message = error instanceof Error ? error.message : String(error ?? '');
        const bracketed = /^\[([A-Z0-9_]+)\]/.exec(message.trim())?.[1];
        return Boolean(bracketed && fatalCodes.has(bracketed));
      };
      const isNotRegisteredError = (error: unknown): boolean => {
        const message = error instanceof Error ? error.message : String(error ?? '');
        return /Agent '[^']+' is not registered/i.test(message);
      };
      const totalDeadline = Date.now() + 5_000;
      const attemptGeneration = getAgentCapabilitiesGeneration(deviceId);
      for (const agentKind of candidates) {
        const remainingMs = totalDeadline - Date.now();
        if (remainingMs <= 0) return undefined;
        let expired = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<undefined>((resolve) => {
          deadlineTimer = setTimeout(() => {
            expired = true;
            resolve(undefined);
          }, remainingMs);
        });
        try {
          const probe = invoke<unknown>(deviceId, 'maker:get-capabilities', [agentKind], {
            background: false,
            requestTimeoutMs: Math.min(4_000, remainingMs),
            preSend: () => {
              if (expired || !isCurrent()) throw new Error('Capability probe is no longer needed');
            },
          });
          const raw = await Promise.race([probe, deadline]);
          if (expired || !isCurrent() || getAgentCapabilitiesGeneration(deviceId) !== attemptGeneration) {
            return undefined;
          }
          const normalized = normalizeMobileAgentCapabilities(raw);
          if (normalized) {
            commitAgentCapabilities(deviceId, agentKind, attemptGeneration, normalized, raw);
            return normalized.supportsScheduleDesktopNotification;
          }
          return undefined;
        } catch (error) {
          if (!isCurrent()) return undefined;
          if (isFatalProbeError(error)) throw error;
          if (isNotRegisteredError(error)) continue;
          return undefined;
        } finally {
          clearTimeout(deadlineTimer);
        }
      }
      return undefined;
    },
    [invoke, isCurrent],
  );

  const createAutomation = useCallback(
    async (deviceId: string, payload: RemoteScheduleWriteInput): Promise<void> => {
      await openLink(deviceId);
      if (!isCurrent()) return;
      const maker = makeTransport(deviceId);
      const supportsDesktopNotify = payload.notify?.desktop
        ? await resolveScheduleDesktopNotificationSupport(deviceId, payload)
        : undefined;
      if (!isCurrent()) return;
      const created = await maker.schedule.create(
        applyScheduleDesktopNotificationCapability(payload, supportsDesktopNotify),
      );
      if (isCurrent()) {
        cacheFullSchedule(deviceId, created, { updateList: true });
        void loadDeviceSchedules(deviceId, { silent: true });
      }
    },
    [
      cacheFullSchedule,
      isCurrent,
      loadDeviceSchedules,
      makeTransport,
      openLink,
      resolveScheduleDesktopNotificationSupport,
    ],
  );

  const updateAutomation = useCallback(
    async (deviceId: string, scheduleId: string, payload: RemoteScheduleWriteInput): Promise<void> => {
      await openLink(deviceId);
      if (!isCurrent()) return;
      const maker = makeTransport(deviceId);
      const supportsDesktopNotify = payload.notify?.desktop
        ? await resolveScheduleDesktopNotificationSupport(deviceId, payload)
        : undefined;
      if (!isCurrent()) return;
      const updated = await maker.schedule.update(
        scheduleId,
        applyScheduleDesktopNotificationCapability(payload, supportsDesktopNotify),
      );
      if (isCurrent()) {
        cacheFullSchedule(deviceId, updated, { updateList: true });
        void loadDeviceSchedules(deviceId, { silent: true });
      }
    },
    [
      cacheFullSchedule,
      isCurrent,
      loadDeviceSchedules,
      makeTransport,
      openLink,
      resolveScheduleDesktopNotificationSupport,
    ],
  );

  const markRunRead = useCallback(
    async (deviceId: string, scheduleId: string, runId: string): Promise<void> => {
      try {
        await openLink(deviceId);
        if (!isCurrent()) return;
        const maker = makeTransport(deviceId);
        await maker.schedule.markRunRead(runId);
        if (isCurrent()) {
          await loadRuns(deviceId, scheduleId, { silent: true });
        }
      } catch {
      }
    },
    [isCurrent, loadRuns, makeTransport, openLink],
  );

  const markScheduleRunsRead = useCallback(
    async (deviceId: string, scheduleId: string): Promise<void> => {
      try {
        await openLink(deviceId);
        if (!isCurrent()) return;
        const maker = makeTransport(deviceId);
        await maker.schedule.markScheduleRunsRead(scheduleId);
        if (isCurrent()) {
          await loadRuns(deviceId, scheduleId, { silent: true });
        }
      } catch {
      }
    },
    [isCurrent, loadRuns, makeTransport, openLink],
  );

  const deleteRun = useCallback(
    async (deviceId: string, scheduleId: string, runId: string): Promise<void> => {
      try {
        await openLink(deviceId);
        if (!isCurrent()) return;
        await makeTransport(deviceId).schedule.deleteRun(runId);
      } catch (error) {
        if (!isCurrent()) return;
        if (!/schedule run not found/i.test(formatRemoteError(error))) throw error;
      }
      if (isCurrent()) {
        await loadRuns(deviceId, scheduleId, { silent: true });
      }
    },
    [isCurrent, loadRuns, makeTransport, openLink],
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
    pendingStatuses,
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
