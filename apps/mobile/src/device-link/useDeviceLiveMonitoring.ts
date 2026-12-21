import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import type { DeviceView } from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import {
  getEffectiveAppState,
  subscribeAppForegroundState,
} from '@/platform/appForegroundState';
import { useDeviceLink } from './DeviceLinkContext';
import { probeDeviceListLive } from './deviceListLiveProbe';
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
  saveMobilePeerUpdatePolicy,
  type MobilePeerUpdatePolicyPatch,
  startMobilePeerUpdate,
  suspendMobilePeerUpdateVerification,
  syncMobilePeerUpdateVersion,
  type PeerUpdateEntry,
  type StartPeerUpdateResult,
} from './peerAppUpdateStore';
import {
  deriveMobileWolTargets,
  mobileWolStore,
  syncMobileWolOnlineDevices,
  wakeMobileOfflineDevice,
  type MobileWolPeerReader,
  type MobileWolWakeResult,
} from './wolStore';

const DETAIL_LIVE_STATUS_INTERVAL_MS = 15_000;

const selectMachineStatuses = () => machineStatusStore.getSnapshot().entries;
const selectPeerUpdates = () => peerAppUpdateStore.getSnapshot().entries;
const selectPeerPolicies = () => peerAppUpdateStore.getSnapshot().policies;
const selectWolSnapshot = () => mobileWolStore.getSnapshot();

function useAppForeground(): boolean {
  const [foreground, setForeground] = useState(() => getEffectiveAppState() !== 'background');
  useEffect(() => {
    const subscription = subscribeAppForegroundState((state) => {
      setForeground(state === 'active');
    });
    return () => subscription.remove();
  }, []);
  return foreground;
}

function trackStatusSweep(ref: { current: Promise<void> | null }, sweep: Promise<void>): Promise<void> {
  ref.current = sweep;
  return sweep.finally(() => {
    if (ref.current === sweep) ref.current = null;
  });
}

export function useMultiDeviceLiveMonitoring(
  rows: readonly DeviceListItem<DeviceView>[],
  focused: boolean,
  directoryLoaded: boolean,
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
  const wolProxyTargetKey = wolProxyTargets.join('\u0000');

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
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const getPeerLinkIdentity = link.getPeerLinkIdentity;
  const wolPeerReader = useCallback(
    (source: () => readonly DeviceListItem<DeviceView>[]): MobileWolPeerReader => (deviceId) => ({
      link: getPeerLinkIdentity?.(deviceId) ?? null,
      appVersion: source().find((row) => row.device.deviceId === deviceId)?.device.appVersion,
    }),
    [getPeerLinkIdentity],
  );

  useEffect(() => {
    for (const row of rows) syncMobilePeerUpdateVersion(row.device.deviceId, row.device.appVersion);
    syncMobileWolOnlineDevices(rows.map((row) => row.device), { loaded: directoryLoaded });
  }, [rows, directoryLoaded]);

  const canProbeNow = focused && foreground && link.status === 'online';
  const canProbeNowRef = useRef(canProbeNow);
  canProbeNowRef.current = canProbeNow;
  const statusSweepRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    if (!canProbeNow) return;
    let active = true;
    void trackStatusSweep(statusSweepRef, probeDeviceListLive(link.invoke, statusTargetsRef.current, updateTargetsRef.current, {
      shouldContinue: () => active,
      wolProxyTargets: wolProxyTargetsRef.current,
      readWolPeer: wolPeerReader(() => rowsRef.current),
    }));
    return () => {
      active = false;
    };
  }, [canProbeNow, link.connectionEpoch, link.invoke, statusTargetKey, updateTargetKey, wolProxyTargetKey, wolPeerReader]);

  useEffect(() => {
    if (!canProbeNow || !statusTargetKey) return;
    let active = true;
    const timer = setInterval(() => {
      if (statusSweepRef.current) return;
      const entries = machineStatusStore.getSnapshot().entries;
      const targets = statusTargetsRef.current.filter(
        (deviceId) => entries.get(deviceId)?.kind !== 'update-required',
      );
      void trackStatusSweep(statusSweepRef, probeMachineStatuses(link.invoke, targets, {
        force: true,
        shouldContinue: () => active && canProbeNowRef.current,
      }));
    }, DETAIL_LIVE_STATUS_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [canProbeNow, link.connectionEpoch, link.invoke, statusTargetKey]);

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
      for (const row of overrideRows) syncMobilePeerUpdateVersion(row.device.deviceId, row.device.appVersion);
      syncMobileWolOnlineDevices(overrideRows.map((row) => row.device), { loaded: true });
    }
    await trackStatusSweep(statusSweepRef, probeDeviceListLive(link.invoke, nextStatusTargets, nextUpdateTargets, {
      force: true,
      shouldContinue: () => canProbeNowRef.current,
      wolProxyTargets: nextWolProxyTargets,
      readWolPeer: wolPeerReader(() => overrideRows ?? rowsRef.current),
    }));
  }, [link.invoke, wolPeerReader]);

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

export function useSingleDeviceLiveMonitoring(
  device: DeviceView | undefined,
  canOpen: boolean,
  focused: boolean,
) {
  const link = useDeviceLink(device?.deviceId);
  const foreground = useAppForeground();
  const statuses = useSyncExternalStore(machineStatusStore.subscribe, selectMachineStatuses, selectMachineStatuses);
  const updates = useSyncExternalStore(peerAppUpdateStore.subscribe, selectPeerUpdates, selectPeerUpdates);
  const policies = useSyncExternalStore(peerAppUpdateStore.subscribe, selectPeerPolicies, selectPeerPolicies);
  const [refreshingStatus, setRefreshingStatus] = useState(false);

  const deviceId = device?.deviceId ?? '';
  const peerAvailable = !deviceId || link.getPresenceAvailability?.(deviceId) !== false;
  const peerEpoch = deviceId ? link.getDevicePresenceEpoch?.(deviceId) : undefined;
  const statusEligible = Boolean(device && device.online && canOpen && isDesktopDevicePlatform(device.platform));
  const updateEligible = Boolean(device && canProbeMobilePeerUpdate(device, canOpen) && peerAvailable);
  const statusEntry: MachineStatusEntry | undefined = deviceId && statusEligible ? statuses.get(deviceId) : undefined;
  const updateEntry: PeerUpdateEntry | undefined = deviceId && updateEligible && link.status === 'online'
    ? updates.get(deviceId) : undefined;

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

  const statusKind = statusEntry?.kind;
  useEffect(() => {
    if (!activeOnline || !statusEligible || !deviceId || statusKind === 'update-required') return;
    const timer = setInterval(() => {
      void probeMachineStatus(link.invoke, deviceId, { force: true });
    }, DETAIL_LIVE_STATUS_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [activeOnline, deviceId, link.connectionEpoch, link.invoke, statusEligible, statusKind]);

  const verificationOnline = link.status === 'online' && updateEligible;
  const lastVerificationConnection = useRef<{
    deviceId: string;
    connectionEpoch: number;
    peerEpoch: number | undefined;
    online: boolean;
  } | null>(null);

  useEffect(() => {
    if (Platform.OS !== 'ios' || !deviceId) return;
    const previous = lastVerificationConnection.current;
    if (previous?.deviceId === deviceId && previous.online && (
      !verificationOnline || previous.connectionEpoch !== link.connectionEpoch || previous.peerEpoch !== peerEpoch
    )) {
      suspendMobilePeerUpdateVerification(deviceId);
    }
    lastVerificationConnection.current = {
      deviceId, connectionEpoch: link.connectionEpoch, peerEpoch, online: verificationOnline,
    };
  }, [deviceId, link.connectionEpoch, peerEpoch, verificationOnline]);

  useEffect(() => {
    if (!activeOnline || !updateEligible || !deviceId) return;
    void probeMobilePeerUpdate(link.invoke, deviceId, {
      force: Platform.OS === 'ios',
      silent: true,
      observedVersion: device?.appVersion,
    });
  }, [activeOnline, device?.appVersion, deviceId, link.connectionEpoch, link.invoke, peerEpoch, updateEligible]);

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
    const nextUpdateEligible = Boolean(targetDevice && canProbeMobilePeerUpdate(targetDevice, targetCanOpen)
      && link.getPresenceAvailability?.(targetDeviceId) !== false);
    await Promise.all([
      nextStatusEligible ? probeMachineStatus(link.invoke, targetDeviceId, { force: true }) : Promise.resolve(),
      nextUpdateEligible
        ? probeMobilePeerUpdate(link.invoke, targetDeviceId, {
            force: true,
            observedVersion: targetDevice?.appVersion,
          })
        : Promise.resolve(),
    ]);
  }, [canOpen, device, deviceId, link.getPresenceAvailability, link.invoke]);

  const startUpdate = useCallback(
    (
      expectedVersion: string,
      currentVersion: string,
      onBackgroundError?: (errorCode: string) => void,
    ): Promise<StartPeerUpdateResult> => {
      if (!deviceId || !updateEligible || !activeOnlineRef.current) {
        return Promise.resolve({ ok: false, code: 'UNREACHABLE' });
      }
      return startMobilePeerUpdate(link.invoke, deviceId, expectedVersion, currentVersion, onBackgroundError);
    },
    [deviceId, link.invoke, updateEligible],
  );

  const saveUpdatePolicy = useCallback((patch: MobilePeerUpdatePolicyPatch) => {
    if (!deviceId || !updateEligible || !activeOnlineRef.current) return Promise.resolve(false);
    return saveMobilePeerUpdatePolicy(link.invoke, deviceId, patch);
  }, [deviceId, link.invoke, updateEligible]);

  return {
    statusEligible,
    updateEligible,
    peerAvailable,
    statusEntry,
    updateEntry,
    updatePolicy: updateEligible && activeOnline ? policies.get(deviceId) : undefined,
    saveUpdatePolicy,
    refreshingStatus,
    refreshStatus,
    checkUpdate,
    refreshAll,
    startUpdate,
  };
}
