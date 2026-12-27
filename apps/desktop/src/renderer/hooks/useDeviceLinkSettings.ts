import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useRejoinGuidance, type RejoinGuidance } from '@/features/remote-connection-v2/useRejoinGuidance';
import { showMemberConfirmation } from './memberConfirmationToast';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  isDeviceLinkDirectoryStopped,
  isDeviceLinkPermissionDeniedError,
} from '@/features/device-link/deviceLinkDirectoryGuard';
import {
  getCachedDeviceLinkDeviceList,
  renameDeviceLinkDevice,
  removeDeviceLinkDevice,
} from '@/features/device-link/useDeviceLinkDeviceList';

const log = createLogger('useDeviceLinkSettings');

export type DeviceLinkLinkStatus = 'stopped' | 'connecting' | 'online';

export interface ActiveController {
  deviceId: string;
  name: string;
  activity?: 'viewing' | 'executing';
}

export interface DeviceLinkSettings {
  stateKnown: boolean;
  enabled: boolean;
  linkStatus: DeviceLinkLinkStatus;
  connectionIssue: DeviceLinkConnectionIssuePayload | null;
  standby: boolean;
  devices: DeviceLinkDeviceView[] | null;
  controlledBy: ActiveController[];
  revokedControllers: string[];
  disabledControlDeviceIds: string[];
  listError: string | null;
  listDenied: boolean;
  refreshing: boolean;
  refresh: (showSpinner?: boolean) => Promise<void>;
  setEnabled: (next: boolean) => Promise<void>;
  rename: (deviceId: string, name: string | null) => Promise<void>;
  remove: (deviceId: string) => Promise<boolean>;
  disconnect: (deviceId: string) => Promise<void>;
  disconnectAll: () => Promise<void>;
  revoke: (deviceId: string) => Promise<void>;
  restore: (deviceId: string) => Promise<void>;
  setDeviceControlEnabled: (deviceId: string, enabled: boolean) => Promise<void>;
  rejoinGuidance?: RejoinGuidance;
  rejoining: boolean;
  rejoin: () => Promise<void>;
}

const POLL_INTERVAL_MS = 30_000;
const REJECTED_DELETE_REFRESH_TIMEOUT_MS = 5_000;

interface CachedDeviceLinkStateFields {
  enabled: boolean;
  linkStatus: DeviceLinkLinkStatus;
  connectionIssue: DeviceLinkConnectionIssuePayload | null;
  standby: boolean;
  controlledBy: ActiveController[];
  revokedControllers: string[];
  disabledControlDeviceIds: string[];
}

interface CachedDeviceLinkSettings {
  owner: DataOwnerGeneration;
  state?: CachedDeviceLinkStateFields;
  devices: DeviceLinkDeviceView[] | null;
  devicesUpdatedAt: number;
  devicesAuthoritative: boolean;
}

interface HydratedDeviceLinkSettings {
  state?: CachedDeviceLinkStateFields;
  seedEnabled?: boolean;
  seedLinkStatus?: DeviceLinkLinkStatus;
  seedDisabledControlDeviceIds?: string[];
  devices: DeviceLinkDeviceView[] | null;
}

let settingsCacheByApi = new WeakMap<object, CachedDeviceLinkSettings>();
subscribeDataOwnerGeneration(() => {
  settingsCacheByApi = new WeakMap<object, CachedDeviceLinkSettings>();
});

function currentDeviceLinkApi(): object | null {
  return typeof window !== 'undefined' ? (window.electronAPI?.deviceLink ?? null) : null;
}

function readCachedSettings(api: object | null): HydratedDeviceLinkSettings | null {
  if (!api) return null;
  const cached = settingsCacheByApi.get(api);
  const liveList = getCachedDeviceLinkDeviceList(api);
  if (cached && isDataOwnerGenerationCurrent(cached.owner)) {
    const canAdoptLiveList =
      liveList !== null
      && liveList.updatedAt > cached.devicesUpdatedAt
      && (liveList.authoritative || !cached.devicesAuthoritative);
    const devices = canAdoptLiveList ? liveList.devices : cached.devices;
    if (cached.state) {
      return { state: cached.state, devices };
    }
    if (devices) {
      const self = devices.find((d) => d.isSelf);
      return {
        devices,
        seedEnabled: self?.remoteControlEnabled,
        seedLinkStatus: self ? (self.online ? 'online' : 'connecting') : undefined,
        seedDisabledControlDeviceIds: devices
          .filter((d) => !d.isSelf && !d.controlEnabled)
          .map((d) => d.deviceId),
      };
    }
    return null;
  }
  if (!liveList) return null;
  const self = liveList.devices.find((d) => d.isSelf);
  return {
    devices: liveList.devices,
    seedEnabled: self?.remoteControlEnabled,
    seedLinkStatus: self ? (self.online ? 'online' : 'connecting') : undefined,
    seedDisabledControlDeviceIds: liveList.devices
      .filter((d) => !d.isSelf && !d.controlEnabled)
      .map((d) => d.deviceId),
  };
}

function knowsState(cached: HydratedDeviceLinkSettings | null): boolean {
  return cached?.state !== undefined || cached?.seedEnabled !== undefined;
}

function writeCachedStateFull(
  api: object | null,
  owner: DataOwnerGeneration,
  nextState: CachedDeviceLinkStateFields,
): void {
  if (!api || !isDataOwnerGenerationCurrent(owner)) return;
  const existing = settingsCacheByApi.get(api);
  const base = existing && isDataOwnerGenerationCurrent(existing.owner) ? existing : null;
  settingsCacheByApi.set(api, {
    owner,
    state: nextState,
    devices: base?.devices ?? null,
    devicesUpdatedAt: base?.devicesUpdatedAt ?? 0,
    devicesAuthoritative: base?.devicesAuthoritative ?? false,
  });
}

function writeCachedStatePatch(
  api: object | null,
  owner: DataOwnerGeneration,
  patch: Partial<CachedDeviceLinkStateFields>,
): void {
  if (!api || !isDataOwnerGenerationCurrent(owner)) return;
  const existing = settingsCacheByApi.get(api);
  if (!existing || !isDataOwnerGenerationCurrent(existing.owner) || !existing.state) return;
  settingsCacheByApi.set(api, {
    ...existing,
    owner,
    state: { ...existing.state, ...patch },
  });
}

function writeCachedDevices(
  api: object | null,
  owner: DataOwnerGeneration,
  devices: DeviceLinkDeviceView[] | null,
  authoritative = true,
): void {
  if (!api || !isDataOwnerGenerationCurrent(owner)) return;
  const existing = settingsCacheByApi.get(api);
  const base = existing && isDataOwnerGenerationCurrent(existing.owner) ? existing : null;
  settingsCacheByApi.set(api, {
    owner,
    ...(base?.state ? { state: base.state } : {}),
    devices,
    devicesUpdatedAt: devices !== null ? Date.now() : 0,
    devicesAuthoritative: devices !== null && authoritative,
  });
}

export function useDeviceLinkSettings(active = true, official = true): DeviceLinkSettings {
  const { t } = useTranslation();
  const ownerGeneration = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const { guidance, record } = useRejoinGuidance(active && official, ownerGeneration);
  const initialCache = readCachedSettings(currentDeviceLinkApi());
  const [stateKnown, setStateKnown] = useState(knowsState(initialCache));
  const [enabled, setEnabledState] = useState(
    initialCache?.state?.enabled ?? initialCache?.seedEnabled ?? false,
  );
  const [linkStatus, setLinkStatus] = useState<DeviceLinkLinkStatus>(
    initialCache?.state?.linkStatus ?? initialCache?.seedLinkStatus ?? 'stopped',
  );
  const [connectionIssue, setConnectionIssue] = useState<DeviceLinkConnectionIssuePayload | null>(
    initialCache?.state?.connectionIssue ?? null,
  );
  const [standby, setStandby] = useState(initialCache?.state?.standby ?? false);
  const [savedDevices, setDevices] = useState<DeviceLinkDeviceView[] | null>(initialCache?.devices ?? null);
  const [controlledBy, setControlledBy] = useState<ActiveController[]>(
    initialCache?.state?.controlledBy ?? [],
  );
  const [revokedControllers, setRevokedControllers] = useState<string[]>(
    initialCache?.state?.revokedControllers ?? [],
  );
  const initialDisabledIds =
    initialCache?.state?.disabledControlDeviceIds ?? initialCache?.seedDisabledControlDeviceIds ?? [];
  const [savedDisabledIds, setSavedDisabledIds] = useState<string[]>(initialDisabledIds);
  const [listError, setListError] = useState<string | null>(null);
  const [listDenied, setListDenied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [rejoining, setRejoining] = useState(false);
  const mounted = useRef(true);
  const refreshGeneration = useRef(0);
  const settledRefreshGeneration = useRef(0);
  const statusEventVersionRef = useRef(0);
  const listBlockedByStoppedRef = useRef(initialCache?.state?.linkStatus === 'stopped');
  const listBlockedByPermissionRef = useRef(false);
  const savedDisabledControlDeviceIdsRef = useRef<string[]>(initialDisabledIds);
  const [pendingToggles, setPendingToggles] = useState(() => new Map<string, { enabled: boolean }>());
  const pendingControlTogglesRef = useRef(pendingToggles);
  const { devices, disabledControlDeviceIds } = useMemo(() => {
    if (!pendingToggles.size) return { devices: savedDevices, disabledControlDeviceIds: savedDisabledIds };
    const disabled = new Set(savedDisabledIds);
    for (const [id, toggle] of pendingToggles) {
      if (toggle.enabled) disabled.delete(id);
      else disabled.add(id);
    }
    return {
      devices: savedDevices?.map((device) => {
        const toggle = pendingToggles.get(device.deviceId);
        return toggle ? { ...device, controlEnabled: toggle.enabled } : device;
      }) ?? null,
      disabledControlDeviceIds: [...disabled],
    };
  }, [pendingToggles, savedDevices, savedDisabledIds]);
  const ownershipEventVersion = useRef(0);
  const enabledEventVersion = useRef(0);
  const retryState = useRef<(() => void) | null>(null);
  const latestList = useRef<{ devices: DeviceLinkDeviceView[] | null; ok: boolean }>({
    devices: initialCache?.devices ?? null,
    ok: initialCache?.devices !== null && initialCache?.devices !== undefined,
  });

  const seenOwnerRef = useRef<DataOwnerGeneration>(ownerGeneration);
  useEffect(() => {
    if (seenOwnerRef.current === ownerGeneration) return;
    seenOwnerRef.current = ownerGeneration;
    refreshGeneration.current += 1;
    statusEventVersionRef.current += 1;
    listBlockedByStoppedRef.current = false;
    listBlockedByPermissionRef.current = false;
    latestList.current = { devices: null, ok: false };
    savedDisabledControlDeviceIdsRef.current = [];
    pendingControlTogglesRef.current = new Map();
    setPendingToggles(pendingControlTogglesRef.current);
    setStateKnown(false);
    setEnabledState(false);
    setLinkStatus('stopped');
    setConnectionIssue(null);
    setStandby(false);
    setDevices(null);
    setControlledBy([]);
    setRevokedControllers([]);
    setSavedDisabledIds([]);
    setListError(null);
    setListDenied(false);
  }, [ownerGeneration]);

  const applyDisabledControlDeviceIds = useCallback((savedIds: string[]) => {
    savedDisabledControlDeviceIdsRef.current = savedIds;
    setSavedDisabledIds(savedIds);
    const owner = getDataOwnerGeneration();
    const api = currentDeviceLinkApi();
    writeCachedStatePatch(api, owner, { disabledControlDeviceIds: savedIds });
    const list = latestList.current.devices;
    if (list === null) return;
    const disabled = new Set(savedIds);
    const saved = list.map((device) => {
      const controlEnabled = !disabled.has(device.deviceId);
      return device.controlEnabled === controlEnabled ? device : { ...device, controlEnabled };
    });
    latestList.current = { ...latestList.current, devices: saved };
    writeCachedDevices(api, owner, saved, true);
    setDevices(saved);
  }, []);

  const refresh = useCallback(
    async (showSpinner = false) => {
      if (!active) return;
      retryState.current?.();
      if (!showSpinner && (listBlockedByStoppedRef.current || listBlockedByPermissionRef.current)) return;
      record();
      const generation = ++refreshGeneration.current;
      const statusVersionAtStart = statusEventVersionRef.current;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      const isCurrentRefresh = () =>
        mounted.current &&
        generation === refreshGeneration.current &&
        statusVersionAtStart === statusEventVersionRef.current &&
        isDataOwnerGenerationCurrent(owner);
      if (showSpinner) setRefreshing(true);
      try {
        if (showSpinner && (listBlockedByStoppedRef.current || listBlockedByPermissionRef.current)) {
          const stopped = await isDeviceLinkDirectoryStopped();
          if (!isCurrentRefresh()) return;
          if (stopped) {
            listBlockedByStoppedRef.current = true;
            return;
          }
          listBlockedByStoppedRef.current = false;
          listBlockedByPermissionRef.current = false;
        }
        const started = Date.now();
        const mono = performance.now();
        const pendingAtStart = pendingControlTogglesRef.current;
        const directory = await window.electronAPI.deviceLink.listDevices();
        const list = directory.devices;
        if (!isCurrentRefresh() || listBlockedByStoppedRef.current) return;
        listBlockedByPermissionRef.current = false;
        settledRefreshGeneration.current = generation;
        record(directory, started, mono);
        const saved = new Set(savedDisabledControlDeviceIdsRef.current);
        for (const device of list) {
          if (pendingAtStart.has(device.deviceId) || pendingControlTogglesRef.current.has(device.deviceId)) continue;
          if (device.controlEnabled) saved.delete(device.deviceId);
          else saved.add(device.deviceId);
        }
        latestList.current = { devices: list, ok: true };
        applyDisabledControlDeviceIds([...saved]);
        setListError(null);
        setListDenied(false);
      } catch (err) {
        log.warn('listDevices failed', err);
        if (!isCurrentRefresh()) return;
        settledRefreshGeneration.current = generation;
        if (isDeviceLinkPermissionDeniedError(err)) {
          record('denied');
          listBlockedByPermissionRef.current = true;
          setListDenied(true);
          latestList.current = { devices: null, ok: false };
          writeCachedDevices(api, owner, null, false);
          setDevices(null);
          setListError(null);
          return;
        }
        latestList.current = { ...latestList.current, ok: false };
        const ipcErr = extractIpcError(err);
        setListError(
          ipcErr?.code === 'DEVICE_LINK_UNAVAILABLE'
            ? t('settings.devices.error.unavailable')
            : t('settings.devices.error.listFailed'),
        );
      } finally {
        if (mounted.current && showSpinner) setRefreshing(false);
      }
    },
    [active, applyDisabledControlDeviceIds, record, t],
  );

  useEffect(() => {
    mounted.current = true;
    if (!active) {
      return () => {
        mounted.current = false;
      };
    }
    const api = currentDeviceLinkApi();
    const owner = ownerGeneration;
    const warm = readCachedSettings(api);
    if (warm) {
      if (knowsState(warm)) setStateKnown(true);
      if (warm.state) {
        setEnabledState(warm.state.enabled);
        setLinkStatus(warm.state.linkStatus);
        setConnectionIssue(warm.state.connectionIssue);
        setStandby(warm.state.standby);
        setControlledBy(warm.state.controlledBy);
        setRevokedControllers(warm.state.revokedControllers);
        savedDisabledControlDeviceIdsRef.current = warm.state.disabledControlDeviceIds;
        setSavedDisabledIds(warm.state.disabledControlDeviceIds);
      } else {
        if (warm.seedEnabled !== undefined) setEnabledState(warm.seedEnabled);
        if (warm.seedLinkStatus !== undefined) setLinkStatus(warm.seedLinkStatus);
        if (warm.seedDisabledControlDeviceIds !== undefined) {
          savedDisabledControlDeviceIdsRef.current = warm.seedDisabledControlDeviceIds;
          setSavedDisabledIds(warm.seedDisabledControlDeviceIds);
        }
      }
      if (warm.devices !== null) {
        latestList.current = { devices: warm.devices, ok: true };
        setDevices(warm.devices);
        setListError(null);
      }
    }

    const initiallyStopped = warm?.state?.linkStatus === 'stopped';
    listBlockedByStoppedRef.current = initiallyStopped;
    listBlockedByPermissionRef.current = false;

    let controllerRevision = 0;
    let disposed = false;
    let latestEnabled = warm?.state?.enabled ?? warm?.seedEnabled ?? false;
    let latestLinkStatus: DeviceLinkLinkStatus =
      warm?.state?.linkStatus ?? warm?.seedLinkStatus ?? 'stopped';
    let latestStandby = warm?.state?.standby ?? false;
    let latestControlledBy = warm?.state?.controlledBy ?? [];

    const offOwnership = window.electronAPI.deviceLink.onOwnershipChanged((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      ownershipEventVersion.current += 1;
      const nextStandby = p.standby === true;
      latestStandby = nextStandby;
      writeCachedStatePatch(api, owner, { standby: nextStandby });
      setStandby(nextStandby);
    });
    const offEnabled = window.electronAPI.deviceLink.onControlEnabledChanged?.((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      enabledEventVersion.current++;
      latestEnabled = p.remoteControlEnabled;
      writeCachedStatePatch(api, owner, { enabled: p.remoteControlEnabled });
      setEnabledState(p.remoteControlEnabled);
    });
    const offControlled = window.electronAPI.deviceLink.onControlledState((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      controllerRevision++;
      const nextControllers = p.controllers ?? [];
      latestControlledBy = nextControllers;
      writeCachedStatePatch(api, owner, { controlledBy: nextControllers });
      setControlledBy(nextControllers);
    });
    const loadState = () => {
      retryState.current = null;
      const ownershipVersionAtGetState = ownershipEventVersion.current;
      const enabledVersionAtGetState = enabledEventVersion.current;
      const statusVersionAtGetState = statusEventVersionRef.current;
      const controllerRevisionAtGetState = controllerRevision;
      void window.electronAPI.deviceLink
        .getState()
        .then((s) => {
          if (disposed || !mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
          setStateKnown(true);
          const nextEnabled =
            enabledEventVersion.current === enabledVersionAtGetState ? s.remoteControlEnabled : latestEnabled;
          const statusIsFresh = statusEventVersionRef.current === statusVersionAtGetState;
          const nextLinkStatus = statusIsFresh ? s.linkStatus : latestLinkStatus;
          const nextStandby =
            ownershipEventVersion.current === ownershipVersionAtGetState ? s.standby === true : latestStandby;
          const nextControllers =
            controllerRevision === controllerRevisionAtGetState ? (s.controlledBy ?? []) : latestControlledBy;
          latestEnabled = nextEnabled;
          latestLinkStatus = nextLinkStatus;
          latestStandby = nextStandby;
          latestControlledBy = nextControllers;
          if (enabledEventVersion.current === enabledVersionAtGetState) setEnabledState(nextEnabled);
          if (statusIsFresh) {
            setLinkStatus(s.linkStatus);
            if (s.linkStatus === 'stopped') {
              record();
              listBlockedByStoppedRef.current = true;
              refreshGeneration.current += 1;
              latestList.current = { devices: null, ok: false };
              writeCachedDevices(api, owner, null, false);
              setDevices(null);
              setListError(null);
            } else {
              const wasBlocked = listBlockedByStoppedRef.current || listBlockedByPermissionRef.current;
              listBlockedByStoppedRef.current = false;
              listBlockedByPermissionRef.current = false;
              if (wasBlocked) void refresh();
            }
          }
          setConnectionIssue(s.connectionIssue ?? null);
          if (ownershipEventVersion.current === ownershipVersionAtGetState) setStandby(nextStandby);
          if (controllerRevision === controllerRevisionAtGetState) setControlledBy(nextControllers);
          const nextRevoked = s.revokedControllers ?? [];
          const nextDisabled = s.disabledControlDeviceIds ?? [];
          setRevokedControllers(nextRevoked);
          writeCachedStateFull(api, owner, {
            enabled: nextEnabled,
            linkStatus: nextLinkStatus,
            connectionIssue: s.connectionIssue ?? null,
            standby: nextStandby,
            controlledBy: nextControllers,
            revokedControllers: nextRevoked,
            disabledControlDeviceIds: nextDisabled,
          });
          applyDisabledControlDeviceIds(nextDisabled);
        })
        .catch((err) => {
          log.warn('getState failed', err);
          if (!disposed) retryState.current = loadState;
        });
    };
    loadState();
    if (!initiallyStopped) void refresh();

    const offPresence = window.electronAPI.deviceLink.onPresenceChanged(() => {
      if (
        disposed ||
        !isDataOwnerGenerationCurrent(owner) ||
        listBlockedByStoppedRef.current ||
        listBlockedByPermissionRef.current
      )
        return;
      void refresh();
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      if (p.dataPathChangedDeviceId && p.status === latestLinkStatus) return;
      statusEventVersionRef.current += 1;
      record();
      latestLinkStatus = p.status;
      setLinkStatus(p.status);
      if (p.status === 'stopped') {
        listBlockedByStoppedRef.current = true;
        refreshGeneration.current += 1;
        latestList.current = { devices: null, ok: false };
        setDevices(null);
        setListError(null);
        writeCachedStatePatch(api, owner, { linkStatus: 'stopped', controlledBy: [] });
        writeCachedDevices(api, owner, null, false);
      } else {
        const wasBlocked = listBlockedByStoppedRef.current || listBlockedByPermissionRef.current;
        listBlockedByStoppedRef.current = false;
        listBlockedByPermissionRef.current = false;
        writeCachedStatePatch(api, owner, { linkStatus: p.status });
        if (p.status === 'online') {
          loadState();
          void refresh();
        } else if (wasBlocked) {
          void refresh();
        }
      }
    });
    const offIssue = window.electronAPI.deviceLink.onConnectionIssue((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      writeCachedStatePatch(api, owner, { connectionIssue: p.issue });
      setConnectionIssue(p.issue);
    });
    const offControlTarget = window.electronAPI.deviceLink.onControlTargetChanged((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      applyDisabledControlDeviceIds(p.disabledControlDeviceIds ?? []);
    });
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      refreshGeneration.current += 1;
      mounted.current = false;
      offPresence();
      offStatus();
      offIssue();
      offOwnership();
      offEnabled?.();
      offControlled();
      offControlTarget();
      clearInterval(timer);
      retryState.current = null;
    };
  }, [active, applyDisabledControlDeviceIds, ownerGeneration, record, refresh]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      const prev = enabled;
      const version = ++enabledEventVersion.current;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      const pending = next ? undefined : toast.loading(t('localAgent.revoking'));
      setEnabledState(next);
      writeCachedStatePatch(api, owner, { enabled: next });
      try {
        const state = await window.electronAPI.deviceLink.setEnabled(next);
        showMemberConfirmation(state, t, t(next ? 'settings.devices.toast.enabled' : 'settings.devices.toast.disabled'), owner);
      } catch (err) {
        log.warn('setEnabled failed', err);
        if (version === enabledEventVersion.current && !String(err).includes('[MEMBER_POLICY_PUBLISHED]')) {
          setEnabledState(prev);
          writeCachedStatePatch(api, owner, { enabled: prev });
        }
        toast.error(t('settings.devices.toast.toggleFailed'));
      } finally { if (pending) toast.dismiss(pending); }
    },
    [enabled, t],
  );

  const rename = useCallback(
    async (deviceId: string, name: string | null) => {
      const nextName = typeof name === 'string' ? name.trim() : null;
      if (typeof name === 'string' && !nextName) return;
      try {
        const result = await window.electronAPI.deviceLink.renameDevice(deviceId, nextName);
        remoteProjectsStore.renameDevice(deviceId, result.name);
        renameDeviceLinkDevice(deviceId, result.name);
        void refresh();
      } catch (err) {
        log.warn('renameDevice failed', err);
        toast.error(t('settings.devices.toast.renameFailed'));
        if (mounted.current) void refresh();
      }
    },
    [refresh, t],
  );

  const remove = useCallback(
    async (deviceId: string): Promise<boolean> => {
      try {
        const result = await window.electronAPI.deviceLink.deleteDevice(deviceId);
        if (!result.deleted || result.deviceId !== deviceId) {
          toast.error(t('settings.devices.toast.deleteFailed'));
          return false;
        }
        refreshGeneration.current += 1;
        const owner = getDataOwnerGeneration();
        const api = currentDeviceLinkApi();
        setDevices((current) => {
          const next = current?.filter((device) => device.deviceId !== deviceId) ?? current;
          if (next !== null) {
            latestList.current = { devices: next, ok: true };
            writeCachedDevices(api, owner, next, true);
          }
          return next;
        });
        remoteProjectsStore.removeDevice(deviceId);
        removeDeviceLinkDevice(deviceId);
        void refresh();
        toast.success(t('settings.devices.toast.deleted'));
        return true;
      } catch (err) {
        log.warn('deleteDevice failed', err);
        const ipcErr = extractIpcError(err);
        if (ipcErr?.code !== 'ALREADY_EXISTS') {
          toast.error(t('settings.devices.toast.deleteFailed'));
          if (mounted.current) void refresh();
          return false;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const refreshing = refresh();
        const rejectedRefreshGeneration = refreshGeneration.current;
        await Promise.race([
          refreshing,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, REJECTED_DELETE_REFRESH_TIMEOUT_MS);
          }),
        ]);
        clearTimeout(timer);
        const newerPending =
          timedOut &&
          refreshGeneration.current !== rejectedRefreshGeneration &&
          refreshGeneration.current !== settledRefreshGeneration.current;
        if (timedOut && refreshGeneration.current === rejectedRefreshGeneration) {
          refreshGeneration.current += 1;
        }
        const { devices: listed, ok } = latestList.current;
        const target = ok ? listed?.find((device) => device.deviceId === deviceId) : undefined;
        toast.error(
          t(
            newerPending || (ok && listed && !target)
              ? 'settings.devices.toast.deleteFailed'
              : target && !target.online
                ? 'settings.devices.toast.deleteRejectedWhileOffline'
                : 'settings.devices.toast.deleteOnline',
          ),
        );
        return false;
      }
    },
    [refresh, t],
  );

  const disconnect = useCallback(async (deviceId: string) => {
    try {
      await window.electronAPI.deviceLink.disconnectController(deviceId);
    } catch (err) {
      log.warn('disconnect failed', err);
      toast.error(t('settings.devices.toast.disconnectFailed'));
    }
  }, [t]);

  const disconnectAll = useCallback(async () => {
    try {
      await window.electronAPI.deviceLink.disconnectAll();
      toast.success(t('settings.devices.toast.disconnected'));
    } catch (err) {
      log.warn('disconnectAll failed', err);
      toast.error(t('settings.devices.toast.disconnectFailed'));
    }
  }, [t]);

  const revoke = useCallback(
    async (deviceId: string) => {
      const prev = revokedControllers;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      const optimistic = prev.includes(deviceId) ? prev : [...prev, deviceId];
      setRevokedControllers(optimistic);
      writeCachedStatePatch(api, owner, { revokedControllers: optimistic });
      const pending = toast.loading(t('localAgent.revoking'));
      try {
        const state = await window.electronAPI.deviceLink.revoke(deviceId);
        showMemberConfirmation(state, t, t('settings.remoteControl.toast.revoked'), owner);
      } catch (err) {
        log.warn('revoke failed', err);
        if (!String(err).includes('[MEMBER_POLICY_PUBLISHED]')) {
          setRevokedControllers(prev);
          writeCachedStatePatch(api, owner, { revokedControllers: prev });
        }
        toast.error(t('settings.remoteControl.toast.revokeFailed'));
      } finally { toast.dismiss(pending); }
    },
    [revokedControllers, t],
  );

  const restore = useCallback(
    async (deviceId: string) => {
      const prev = revokedControllers;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      const optimistic = prev.filter((id) => id !== deviceId);
      setRevokedControllers(optimistic);
      writeCachedStatePatch(api, owner, { revokedControllers: optimistic });
      try {
        const state = await window.electronAPI.deviceLink.restore(deviceId);
        showMemberConfirmation(state, t, t('settings.remoteControl.toast.restored'), owner);
      } catch (err) {
        log.warn('restore failed', err);
        if (!String(err).includes('[MEMBER_POLICY_PUBLISHED]')) {
          setRevokedControllers(prev);
          writeCachedStatePatch(api, owner, { revokedControllers: prev });
        }
        toast.error(t('settings.remoteControl.toast.restoreFailed'));
      }
    },
    [revokedControllers, t],
  );

  const setDeviceControlEnabled = useCallback(
    async (deviceId: string, next: boolean) => {
      const owner = getDataOwnerGeneration();
      const toggle = { enabled: next };
      const settle = () => {
        if (pendingControlTogglesRef.current.get(deviceId) === toggle) {
          const pending = new Map(pendingControlTogglesRef.current);
          pending.delete(deviceId);
          pendingControlTogglesRef.current = pending;
          setPendingToggles(pending);
        }
      };
      pendingControlTogglesRef.current = new Map(pendingControlTogglesRef.current).set(deviceId, toggle);
      setPendingToggles(pendingControlTogglesRef.current);
      try {
        const result = await window.electronAPI.deviceLink.setDeviceControlEnabled(deviceId, next);
        if (!isDataOwnerGenerationCurrent(owner)) return;
        settle();
        applyDisabledControlDeviceIds(result.disabledControlDeviceIds);
        toast.success(
          t(
            next
              ? 'settings.devices.toast.controlEnabled'
              : 'settings.devices.toast.controlDisabled',
          ),
        );
      } catch (err) {
        log.warn('setDeviceControlEnabled failed', err);
        if (!isDataOwnerGenerationCurrent(owner)) return;
        settle();
        toast.error(t('settings.devices.toast.controlToggleFailed'));
      }
    },
    [applyDisabledControlDeviceIds, t],
  );

  const rejoinInFlight = useRef(false);
  const rejoin = useCallback(async () => {
    if (rejoinInFlight.current) return;
    rejoinInFlight.current = true;
    setRejoining(true);
    try {
      const result = await window.electronAPI.deviceLink.rejoin();
      if (result.agentNet === 'requires-approval') {
        guidance.notify('error');
      } else {
        toast.success(
          t(result.agentNet === 'failed' ? 'settings.devices.rejoin.doneWithoutAgentNet' : 'settings.devices.rejoin.done'),
        );
      }
      if (mounted.current) void refresh();
    } catch (err) {
      const code = extractIpcError(err)?.code;
      if (code === 'AGENT_NET_REJOIN_REQUIRES_APPROVAL') return guidance.notify('error');
      log.warn('rejoin failed', err);
      toast.error(
        t(
          code === 'NOT_FOUND'
            ? 'settings.devices.rejoin.unsupported'
            : code === 'PRECONDITION_FAILED'
              ? 'settings.devices.rejoin.agentNetFailed'
              : 'settings.devices.rejoin.failed',
        ),
      );
    } finally {
      rejoinInFlight.current = false;
      if (mounted.current) setRejoining(false);
    }
  }, [guidance.notify, refresh, t]);

  return {
    stateKnown,
    enabled,
    linkStatus,
    connectionIssue,
    standby,
    devices,
    controlledBy,
    revokedControllers,
    disabledControlDeviceIds,
    listError,
    listDenied,
    refreshing,
    refresh,
    setEnabled,
    rename,
    remove,
    disconnect,
    disconnectAll,
    revoke,
    restore,
    setDeviceControlEnabled,
    rejoinGuidance: guidance,
    rejoining,
    rejoin,
  };
}
