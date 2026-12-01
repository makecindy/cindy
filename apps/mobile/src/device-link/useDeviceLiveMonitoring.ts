import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import type { DeviceView } from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import { useDeviceLink } from './DeviceLinkContext';
import { isDesktopDevicePlatform } from './machineStatusPresentation';
import {
  machineStatusStore,
  probeMachineStatus,
  probeMachineStatuses,
  type MachineStatusEntry,
} from './machineStatusStore';
import {
  canProbeMobilePeerUpdate,
  peerAppUpdateStore,
  probeMobilePeerUpdate,
  probeMobilePeerUpdates,
  startMobilePeerUpdate,
  syncMobilePeerUpdateVersion,
  type PeerUpdateEntry,
  type StartPeerUpdateResult,
} from './peerAppUpdateStore';

/** Single-device detail live telemetry refresh cadence while screen is focused and active. */
const DETAIL_LIVE_STATUS_INTERVAL_MS = 15_000;

const selectMachineStatuses = () => machineStatusStore.getSnapshot().entries;
const selectPeerUpdates = () => peerAppUpdateStore.getSnapshot().entries;

function useAppForeground(): boolean {
  const [foreground, setForeground] = useState(() => AppState.currentState !== 'background');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      setForeground(state === 'active');
    });
    return () => subscription.remove();
  }, []);
  return foreground;
}

/**
 * Multi-computer list monitoring: probes online controllable desktop devices once
 * on focus (respecting 15s cooldown & 4-way concurrency cap) and on explicit pull-to-refresh.
 * No background interval timer on the list screen.
 */
export function useMultiDeviceLiveMonitoring(
  rows: readonly DeviceListItem<DeviceView>[],
  focused: boolean,
) {
  const link = useDeviceLink();
  const foreground = useAppForeground();
  const statuses = useSyncExternalStore(machineStatusStore.subscribe, selectMachineStatuses, selectMachineStatuses);
  const updates = useSyncExternalStore(peerAppUpdateStore.subscribe, selectPeerUpdates, selectPeerUpdates);

  const statusTargets = useMemo(
    () => rows
      .filter((row) => row.canOpen && isDesktopDevicePlatform(row.device.platform))
      .map((row) => row.device.deviceId),
    [rows],
  );
  const statusTargetKey = statusTargets.join('\u0000');

  const updateTargets = useMemo(
    () => rows
      .filter((row) => canProbeMobilePeerUpdate(row.device, row.canOpen))
      .map((row) => ({ deviceId: row.device.deviceId, observedVersion: row.device.appVersion })),
    [rows],
  );
  const updateTargetKey = updateTargets
    .map((item) => `${item.deviceId}:${item.observedVersion ?? ''}`)
    .join('\u0000');

  const statusTargetsRef = useRef(statusTargets);
  statusTargetsRef.current = statusTargets;
  const updateTargetsRef = useRef(updateTargets);
  updateTargetsRef.current = updateTargets;

  useEffect(() => {
    for (const row of rows) {
      syncMobilePeerUpdateVersion(row.device.deviceId, row.device.appVersion);
    }
  }, [rows]);

  const canProbeNow = focused && foreground && link.status === 'online';
  // 批量探测每领取下一台设备前读一次:页面失焦、切后台或断线后,剩余设备不再发请求。
  const canProbeNowRef = useRef(canProbeNow);
  canProbeNowRef.current = canProbeNow;

  useEffect(() => {
    if (!canProbeNow) return;
    let active = true;
    if (statusTargetsRef.current.length > 0) {
      void probeMachineStatuses(link.invoke, statusTargetsRef.current, { shouldContinue: () => active });
    }
    return () => {
      active = false;
    };
  }, [canProbeNow, link.connectionEpoch, link.invoke, statusTargetKey]);

  useEffect(() => {
    if (!canProbeNow) return;
    let active = true;
    if (updateTargetsRef.current.length > 0) {
      void probeMobilePeerUpdates(link.invoke, updateTargetsRef.current, { shouldContinue: () => active });
    }
    return () => {
      active = false;
    };
  }, [canProbeNow, link.connectionEpoch, link.invoke, updateTargetKey]);

  const refreshLive = useCallback(async () => {
    if (link.status !== 'online') return;
    const shouldContinue = () => canProbeNowRef.current;
    await Promise.all([
      probeMachineStatuses(link.invoke, statusTargetsRef.current, { force: true, shouldContinue }),
      probeMobilePeerUpdates(link.invoke, updateTargetsRef.current, { force: true, shouldContinue }),
    ]);
  }, [link.invoke, link.status]);

  const startUpdate = useCallback(
    (
      deviceId: string,
      expectedVersion: string,
      currentVersion: string,
      onBackgroundError?: (errorCode: string) => void,
    ): Promise<StartPeerUpdateResult> =>
      startMobilePeerUpdate(link.invoke, deviceId, expectedVersion, currentVersion, onBackgroundError),
    [link.invoke],
  );

  return {
    statuses,
    updates,
    refreshLive,
    startUpdate,
  };
}

/**
 * Single-device detail monitoring: reuses fresh list cache immediately, supports manual refresh,
 * and gently refreshes live status every 15s while focused in foreground (single-flight guarded).
 */
export function useSingleDeviceLiveMonitoring(
  device: DeviceView | undefined,
  canOpen: boolean,
  focused: boolean,
) {
  const link = useDeviceLink();
  const foreground = useAppForeground();
  const statuses = useSyncExternalStore(machineStatusStore.subscribe, selectMachineStatuses, selectMachineStatuses);
  const updates = useSyncExternalStore(peerAppUpdateStore.subscribe, selectPeerUpdates, selectPeerUpdates);
  const [refreshingStatus, setRefreshingStatus] = useState(false);

  const deviceId = device?.deviceId ?? '';
  const statusEligible = Boolean(device && device.online && canOpen && isDesktopDevicePlatform(device.platform));
  const updateEligible = Boolean(device && canProbeMobilePeerUpdate(device, canOpen));
  // 与列表一致:设备离线或不再可控时不展示缓存的实时状态与更新入口。
  const statusEntry: MachineStatusEntry | undefined = deviceId && statusEligible ? statuses.get(deviceId) : undefined;
  const updateEntry: PeerUpdateEntry | undefined = deviceId && updateEligible ? updates.get(deviceId) : undefined;

  useEffect(() => {
    if (deviceId) syncMobilePeerUpdateVersion(deviceId, device?.appVersion);
  }, [device?.appVersion, deviceId]);

  const activeOnline = focused && foreground && link.status === 'online';

  useEffect(() => {
    if (!activeOnline || !statusEligible || !deviceId) return;
    void probeMachineStatus(link.invoke, deviceId);
  }, [activeOnline, deviceId, link.connectionEpoch, link.invoke, statusEligible]);

  // Bounded single-device live refresh while viewing details; pauses on blur, background,
  // or when target desktop does not support machine status yet.
  const statusKind = statusEntry?.kind;
  useEffect(() => {
    if (!activeOnline || !statusEligible || !deviceId || statusKind === 'update-required') return;
    const timer = setInterval(() => {
      void probeMachineStatus(link.invoke, deviceId, { force: true });
    }, DETAIL_LIVE_STATUS_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [activeOnline, deviceId, link.connectionEpoch, link.invoke, statusEligible, statusKind]);

  useEffect(() => {
    if (!activeOnline || !updateEligible || !deviceId) return;
    void probeMobilePeerUpdate(link.invoke, deviceId, { observedVersion: device?.appVersion });
  }, [activeOnline, device?.appVersion, deviceId, link.connectionEpoch, link.invoke, updateEligible]);

  const refreshStatus = useCallback(async () => {
    if (!statusEligible || !deviceId || link.status !== 'online') return;
    setRefreshingStatus(true);
    try {
      await probeMachineStatus(link.invoke, deviceId, { force: true });
    } finally {
      setRefreshingStatus(false);
    }
  }, [deviceId, link.invoke, link.status, statusEligible]);

  const checkUpdate = useCallback(async () => {
    if (!updateEligible || !deviceId || link.status !== 'online') return;
    await probeMobilePeerUpdate(link.invoke, deviceId, {
      force: true,
      observedVersion: device?.appVersion,
    });
  }, [device?.appVersion, deviceId, link.invoke, link.status, updateEligible]);

  const refreshAll = useCallback(async () => {
    if (!deviceId || link.status !== 'online') return;
    await Promise.all([
      statusEligible ? probeMachineStatus(link.invoke, deviceId, { force: true }) : Promise.resolve(),
      updateEligible
        ? probeMobilePeerUpdate(link.invoke, deviceId, { force: true, observedVersion: device?.appVersion })
        : Promise.resolve(),
    ]);
  }, [device?.appVersion, deviceId, link.invoke, link.status, statusEligible, updateEligible]);

  const startUpdate = useCallback(
    (
      expectedVersion: string,
      currentVersion: string,
      onBackgroundError?: (errorCode: string) => void,
    ): Promise<StartPeerUpdateResult> => {
      if (!deviceId) return Promise.resolve({ ok: false, code: 'UNREACHABLE' });
      return startMobilePeerUpdate(link.invoke, deviceId, expectedVersion, currentVersion, onBackgroundError);
    },
    [deviceId, link.invoke],
  );

  return {
    statusEligible,
    updateEligible,
    statusEntry,
    updateEntry,
    refreshingStatus,
    refreshStatus,
    checkUpdate,
    refreshAll,
    startUpdate,
  };
}
