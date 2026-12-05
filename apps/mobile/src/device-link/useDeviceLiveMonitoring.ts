import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import type { DeviceView } from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import { useDeviceLink } from './DeviceLinkContext';
import { probeDeviceListLive } from './deviceListLiveProbe';
import { isDesktopDevicePlatform } from './machineStatusPresentation';
import {
  machineStatusStore,
  probeMachineStatus,
  type MachineStatusEntry,
} from './machineStatusStore';
import {
  canProbeMobilePeerUpdate,
  peerAppUpdateStore,
  probeMobilePeerUpdate,
  startMobilePeerUpdate,
  syncMobilePeerUpdateVersion,
  type PeerUpdateEntry,
  type StartPeerUpdateResult,
} from './peerAppUpdateStore';
import {
  deriveMobileWolTargets,
  mobileWolStore,
  syncMobileWolOnlineDevices,
  syncMobileWolPeers,
  wakeMobileOfflineDevice,
  type MobileWolWakeResult,
} from './wolStore';

/** Single-device detail live telemetry refresh cadence while screen is focused and active. */
const DETAIL_LIVE_STATUS_INTERVAL_MS = 15_000;

const selectMachineStatuses = () => machineStatusStore.getSnapshot().entries;
const selectPeerUpdates = () => peerAppUpdateStore.getSnapshot().entries;
const selectWolSnapshot = () => mobileWolStore.getSnapshot();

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
 * on focus (respecting 15s cooldown and one shared 4-way concurrency cap across the status and
 * update batches) and on explicit pull-to-refresh.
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
  const wolSnapshot = useSyncExternalStore(mobileWolStore.subscribe, selectWolSnapshot, selectWolSnapshot);

  const statusTargets = useMemo(
    () => rows
      .filter((row) => row.canOpen && isDesktopDevicePlatform(row.device.platform))
      .map((row) => row.device.deviceId),
    [rows],
  );
  const statusTargetKey = statusTargets.join('\u0000');

  const hasOfflineDesktop = useMemo(
    () => rows.some((row) => !row.device.online && isDesktopDevicePlatform(row.device.platform)),
    [rows],
  );
  const wolProxyTargets = useMemo(
    () => (hasOfflineDesktop ? statusTargets : []),
    [hasOfflineDesktop, statusTargets],
  );
  const wolProxyTargetKey = useMemo(() => {
    if (!hasOfflineDesktop) return '';
    return rows
      .filter((row) => row.canOpen && isDesktopDevicePlatform(row.device.platform))
      .map((row) => `${row.device.deviceId}:${row.device.appVersion ?? ''}`)
      .join('\u0000');
  }, [hasOfflineDesktop, rows]);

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
  const wolProxyTargetsRef = useRef(wolProxyTargets);
  wolProxyTargetsRef.current = wolProxyTargets;

  useEffect(() => {
    const onlineIds: string[] = [];
    const wolPeers: Array<{ deviceId: string; online: boolean; appVersion?: string | null; connectionEpoch: number }> = [];
    for (const row of rows) {
      syncMobilePeerUpdateVersion(row.device.deviceId, row.device.appVersion);
      if (row.device.online) onlineIds.push(row.device.deviceId);
      if (isDesktopDevicePlatform(row.device.platform)) {
        wolPeers.push({
          deviceId: row.device.deviceId,
          online: row.device.online,
          appVersion: row.device.appVersion,
          connectionEpoch: link.getConnectionEpoch?.(row.device.deviceId) ?? link.connectionEpoch,
        });
      }
    }
    syncMobileWolOnlineDevices(onlineIds);
    syncMobileWolPeers(wolPeers);
  }, [link.connectionEpoch, link.getConnectionEpoch, rows]);

  const canProbeNow = focused && foreground && link.status === 'online';
  // 批量探测每领取下一台设备前读一次:页面失焦、切后台或断线后,剩余设备不再发请求。
  const canProbeNowRef = useRef(canProbeNow);
  canProbeNowRef.current = canProbeNow;

  // 状态与更新两批合成一轮、先后执行,共用 4 路并发上限。只有更新目标变化(例如版本号变了)时,
  // 状态批次全部命中 15s 冷却,不会重复发请求。
  useEffect(() => {
    if (!canProbeNow) return;
    let active = true;
    void probeDeviceListLive(link.invoke, statusTargetsRef.current, updateTargetsRef.current, {
      shouldContinue: () => active,
      wolProxyTargets: wolProxyTargetsRef.current,
    });
    return () => {
      active = false;
    };
  }, [canProbeNow, link.connectionEpoch, link.invoke, statusTargetKey, updateTargetKey, wolProxyTargetKey]);

  const refreshLive = useCallback(async (overrideRows?: readonly DeviceListItem<DeviceView>[]) => {
    if (!canProbeNowRef.current) return;
    const nextStatusTargets = overrideRows
      ? overrideRows
          .filter((row) => row.canOpen && isDesktopDevicePlatform(row.device.platform))
          .map((row) => row.device.deviceId)
      : statusTargetsRef.current;
    const nextUpdateTargets = overrideRows
      ? overrideRows
          .filter((row) => canProbeMobilePeerUpdate(row.device, row.canOpen))
          .map((row) => ({ deviceId: row.device.deviceId, observedVersion: row.device.appVersion }))
      : updateTargetsRef.current;
    const nextHasOfflineDesktop = overrideRows
      ? overrideRows.some((row) => !row.device.online && isDesktopDevicePlatform(row.device.platform))
      : wolProxyTargetsRef.current.length > 0;
    const nextWolProxyTargets = nextHasOfflineDesktop ? nextStatusTargets : [];
    if (overrideRows) {
      const onlineIds: string[] = [];
      const wolPeers: Array<{ deviceId: string; online: boolean; appVersion?: string | null; connectionEpoch: number }> = [];
      for (const row of overrideRows) {
        syncMobilePeerUpdateVersion(row.device.deviceId, row.device.appVersion);
        if (row.device.online) onlineIds.push(row.device.deviceId);
        if (isDesktopDevicePlatform(row.device.platform)) {
          wolPeers.push({
            deviceId: row.device.deviceId,
            online: row.device.online,
            appVersion: row.device.appVersion,
            connectionEpoch: link.getConnectionEpoch?.(row.device.deviceId) ?? link.connectionEpoch,
          });
        }
      }
      syncMobileWolOnlineDevices(onlineIds);
      syncMobileWolPeers(wolPeers);
    }
    await probeDeviceListLive(link.invoke, nextStatusTargets, nextUpdateTargets, {
      force: true,
      shouldContinue: () => canProbeNowRef.current,
      wolProxyTargets: nextWolProxyTargets,
    });
  }, [link.connectionEpoch, link.getConnectionEpoch, link.invoke]);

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

  const wakeOfflineDevice = useCallback(
    (deviceId: string, proxyDeviceIds: readonly string[]): Promise<MobileWolWakeResult> =>
      wakeMobileOfflineDevice(link.invoke, deviceId, proxyDeviceIds),
    [link.invoke],
  );

  const wolTargets = useMemo(
    () => deriveMobileWolTargets(rows, wolSnapshot.proxyEntries, wolSnapshot.wakePhases),
    [rows, wolSnapshot.proxyEntries, wolSnapshot.wakePhases],
  );

  return {
    statuses,
    updates,
    wolTargets,
    refreshLive,
    startUpdate,
    wakeOfflineDevice,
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
  const activeOnlineRef = useRef(activeOnline);
  activeOnlineRef.current = activeOnline;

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

  const refreshAll = useCallback(async (overrideDevice?: DeviceView, overrideCanOpen?: boolean) => {
    const targetDevice = overrideDevice ?? device;
    const targetDeviceId = targetDevice?.deviceId ?? deviceId;
    const targetCanOpen = overrideCanOpen ?? canOpen;
    if (!targetDeviceId || !activeOnlineRef.current) return;
    if (targetDevice) {
      syncMobilePeerUpdateVersion(targetDeviceId, targetDevice.appVersion);
    }
    const nextStatusEligible = Boolean(
      targetDevice && targetDevice.online && targetCanOpen && isDesktopDevicePlatform(targetDevice.platform),
    );
    const nextUpdateEligible = Boolean(targetDevice && canProbeMobilePeerUpdate(targetDevice, targetCanOpen));
    await Promise.all([
      nextStatusEligible ? probeMachineStatus(link.invoke, targetDeviceId, { force: true }) : Promise.resolve(),
      nextUpdateEligible
        ? probeMobilePeerUpdate(link.invoke, targetDeviceId, {
            force: true,
            observedVersion: targetDevice?.appVersion,
          })
        : Promise.resolve(),
    ]);
  }, [canOpen, device, deviceId, link.invoke]);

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
