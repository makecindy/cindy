import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import type { DeviceView, WolPowerAction } from '@cindy/device-link';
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
  saveMobilePeerUpdatePolicy,
  type MobilePeerUpdatePolicyPatch,
  startMobilePeerUpdate,
  suspendMobilePeerUpdateVerification,
  syncMobilePeerUpdateVersion,
  type PeerUpdateEntry,
  type StartPeerUpdateResult,
} from './peerAppUpdateStore';
import {
  forceStopMobileRemoteDesktop,
  lockMobileRemoteDesktopScreen,
  mobileRemoteDesktopSessionStore,
  probeMobileRemoteDesktopSessions,
  syncMobileRemoteDesktopPeers,
  type MobileRemoteDesktopActionResult,
  type MobileRemoteDesktopSessionEntry,
} from './remoteDesktopSessionStore';
import {
  deriveMobileRemotePowerActions,
  deriveMobileWolTargets,
  mobileWolStore,
  probeMobileWolProxies,
  probeMobileWolProxy,
  requestMobileRemotePower,
  syncMobileWolOnlineDevices,
  wakeMobileOfflineDevice,
  type MobileWolPeerReader,
  type MobileWolPowerResult,
  type MobileWolWakeResult,
} from './wolStore';

const DETAIL_LIVE_STATUS_INTERVAL_MS = 15_000;

const selectMachineStatuses = () => machineStatusStore.getSnapshot().entries;
const selectPeerUpdates = () => peerAppUpdateStore.getSnapshot().entries;
const selectPeerPolicies = () => peerAppUpdateStore.getSnapshot().policies;
const selectRemoteDesktopSessions = () => mobileRemoteDesktopSessionStore.getSnapshot().entries;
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

export function useMultiDeviceLiveMonitoring(
  rows: readonly DeviceListItem<DeviceView>[],
  focused: boolean,
  directoryLoaded: boolean,
) {
  const link = useDeviceLink();
  const foreground = useAppForeground();
  const statuses = useSyncExternalStore(machineStatusStore.subscribe, selectMachineStatuses, selectMachineStatuses);
  const remoteDesktopSessions = useSyncExternalStore(
    mobileRemoteDesktopSessionStore.subscribe,
    selectRemoteDesktopSessions,
    selectRemoteDesktopSessions,
  );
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
    const devices = rows.map((row) => row.device);
    syncMobileWolOnlineDevices(devices, { loaded: directoryLoaded });
    if (focused) {
      syncMobileRemoteDesktopPeers(devices, { loaded: directoryLoaded });
    }
  }, [rows, directoryLoaded, focused]);

  const canProbeNow = focused && foreground && link.status === 'online';
  const canProbeNowRef = useRef(canProbeNow);
  canProbeNowRef.current = canProbeNow;

  useEffect(() => {
    if (!canProbeNow) return;
    let active = true;
    void probeDeviceListLive(link.invoke, statusTargetsRef.current, updateTargetsRef.current, {
      shouldContinue: () => active,
      remoteDesktopSessionTargets: statusTargetsRef.current,
      wolProxyTargets: wolProxyTargetsRef.current,
      readWolPeer: wolPeerReader(() => rowsRef.current),
    });
    return () => {
      active = false;
    };
  }, [canProbeNow, link.connectionEpoch, link.invoke, statusTargetKey, updateTargetKey, wolProxyTargetKey, wolPeerReader]);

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
    await probeDeviceListLive(link.invoke, nextStatusTargets, nextUpdateTargets, {
      force: true,
      shouldContinue: () => canProbeNowRef.current,
      remoteDesktopSessionTargets: nextStatusTargets,
      wolProxyTargets: nextWolProxyTargets,
      readWolPeer: wolPeerReader(() => overrideRows ?? rowsRef.current),
    });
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
    (
      deviceId: string,
      proxyDeviceIds: readonly string[],
      options?: { onTimeout?: () => void },
    ): Promise<MobileWolWakeResult> =>
      wakeMobileOfflineDevice(link.invoke, deviceId, proxyDeviceIds, options),
    [link.invoke],
  );

  const wolTargets = useMemo(
    () => deriveMobileWolTargets(rows, wolSnapshot.proxyEntries, wolSnapshot.wakePhases, wolSnapshot.wakeTimedOutIds),
    [rows, wolSnapshot.proxyEntries, wolSnapshot.wakePhases, wolSnapshot.wakeTimedOutIds],
  );

  return {
    statuses,
    remoteDesktopSessions,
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
  allRows?: readonly DeviceListItem<DeviceView>[],
) {
  const link = useDeviceLink(device?.deviceId);
  const foreground = useAppForeground();
  const statuses = useSyncExternalStore(machineStatusStore.subscribe, selectMachineStatuses, selectMachineStatuses);
  const remoteDesktopSessions = useSyncExternalStore(
    mobileRemoteDesktopSessionStore.subscribe,
    selectRemoteDesktopSessions,
    selectRemoteDesktopSessions,
  );
  const updates = useSyncExternalStore(peerAppUpdateStore.subscribe, selectPeerUpdates, selectPeerUpdates);
  const policies = useSyncExternalStore(peerAppUpdateStore.subscribe, selectPeerPolicies, selectPeerPolicies);
  const wolSnapshot = useSyncExternalStore(mobileWolStore.subscribe, selectWolSnapshot, selectWolSnapshot);
  const [refreshingStatus, setRefreshingStatus] = useState(false);

  const deviceId = device?.deviceId ?? '';
  const peerAvailable = !deviceId || link.getPresenceAvailability?.(deviceId) !== false;
  const peerEpoch = deviceId ? link.getDevicePresenceEpoch?.(deviceId) : undefined;
  const statusEligible = Boolean(device && device.online && canOpen && isDesktopDevicePlatform(device.platform));
  const updateEligible = Boolean(device && canProbeMobilePeerUpdate(device, canOpen) && peerAvailable);
  const statusEntry: MachineStatusEntry | undefined = deviceId && statusEligible ? statuses.get(deviceId) : undefined;
  const remoteSessionEntry: MobileRemoteDesktopSessionEntry | undefined = deviceId && statusEligible
    ? remoteDesktopSessions.get(deviceId)
    : undefined;
  const remoteSessions = remoteSessionEntry?.kind === 'ready' ? remoteSessionEntry.sessions : [];
  const wolProxyEntry = deviceId && statusEligible ? wolSnapshot.proxyEntries.get(deviceId) : undefined;
  const remotePowerActions = useMemo(
    () => (deviceId && statusEligible ? deriveMobileRemotePowerActions(deviceId, wolSnapshot.proxyEntries) : []),
    [deviceId, statusEligible, wolSnapshot.proxyEntries],
  );
  const wolTarget = useMemo(() => {
    if (!device || device.online || !allRows || allRows.length === 0) return undefined;
    return deriveMobileWolTargets(
      allRows,
      wolSnapshot.proxyEntries,
      wolSnapshot.wakePhases,
      wolSnapshot.wakeTimedOutIds,
    ).get(device.deviceId);
  }, [allRows, device, wolSnapshot.proxyEntries, wolSnapshot.wakePhases, wolSnapshot.wakeTimedOutIds]);
  const offlineWolProxyIds = useMemo(() => {
    if (!device || device.online || !allRows || !isDesktopDevicePlatform(device.platform)) return [];
    return allRows
      .filter((row) => row.device.online && row.canOpen && isDesktopDevicePlatform(row.device.platform))
      .map((row) => row.device.deviceId);
  }, [allRows, device]);
  const offlineWolProxyKey = offlineWolProxyIds.join('\u0000');
  const offlineWolProxyIdsRef = useRef(offlineWolProxyIds);
  offlineWolProxyIdsRef.current = offlineWolProxyIds;
  const allRowsRef = useRef(allRows);
  allRowsRef.current = allRows;
  const getPeerLinkIdentity = link.getPeerLinkIdentity;
  const readWolPeer = useCallback<MobileWolPeerReader>((targetId) => ({
    link: getPeerLinkIdentity?.(targetId) ?? null,
    appVersion: allRowsRef.current?.find((row) => row.device.deviceId === targetId)?.device.appVersion
      ?? (targetId === device?.deviceId ? device.appVersion : undefined),
  }), [device?.appVersion, device?.deviceId, getPeerLinkIdentity]);
  const updateEntry: PeerUpdateEntry | undefined = deviceId && updateEligible && link.status === 'online'
    ? updates.get(deviceId) : undefined;

  useEffect(() => {
    if (deviceId) syncMobilePeerUpdateVersion(deviceId, device?.appVersion);
  }, [device?.appVersion, deviceId]);

  useEffect(() => {
    if (allRows && allRows.length > 0) {
      const devices = allRows.map((row) => row.device);
      syncMobileWolOnlineDevices(devices, { loaded: true });
      if (focused) {
        syncMobileRemoteDesktopPeers(
          device
            ? devices.map((item) => (item.deviceId === device.deviceId ? device : item))
            : devices,
          { loaded: true },
        );
      }
    }
  }, [allRows, device, focused]);

  const activeOnline = focused && foreground && link.status === 'online';
  const activeOnlineRef = useRef(activeOnline);
  activeOnlineRef.current = activeOnline;
  const remoteSessionKind = remoteSessionEntry?.kind;
  const remoteSessionKindRef = useRef(remoteSessionKind);
  remoteSessionKindRef.current = remoteSessionKind;

  useEffect(() => {
    if (!activeOnline || !statusEligible || !deviceId) return;
    void probeMachineStatus(link.invoke, deviceId);
    void probeMobileRemoteDesktopSessions(link.invoke, deviceId, {
      force: remoteSessionKindRef.current === 'disabled',
    });
    void probeMobileWolProxy(link.invoke, deviceId, { readPeer: readWolPeer });
  }, [activeOnline, deviceId, link.connectionEpoch, link.invoke, readWolPeer, statusEligible]);

  useEffect(() => {
    if (!activeOnline || offlineWolProxyIdsRef.current.length === 0) return;
    let active = true;
    void probeMobileWolProxies(link.invoke, offlineWolProxyIdsRef.current, {
      shouldContinue: () => active,
      readPeer: readWolPeer,
    });
    return () => {
      active = false;
    };
  }, [activeOnline, link.connectionEpoch, link.invoke, offlineWolProxyKey, readWolPeer]);

  const statusKind = statusEntry?.kind;
  const remoteSessionPollStopped = remoteSessionKind === 'unsupported' || remoteSessionKind === 'disabled';
  useEffect(() => {
    if (!activeOnline || !statusEligible || !deviceId) return;
    if (statusKind === 'update-required' && remoteSessionPollStopped) return;
    const timer = setInterval(() => {
      if (statusKind !== 'update-required') {
        void probeMachineStatus(link.invoke, deviceId, { force: true });
      }
      if (!remoteSessionPollStopped) {
        void probeMobileRemoteDesktopSessions(link.invoke, deviceId, { force: true });
      }
    }, DETAIL_LIVE_STATUS_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [activeOnline, deviceId, link.connectionEpoch, link.invoke, remoteSessionPollStopped, statusEligible, statusKind]);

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
    const nextOfflineProxies = targetDevice && !targetDevice.online
      ? offlineWolProxyIdsRef.current
      : [];
    await Promise.all([
      nextStatusEligible ? probeMachineStatus(link.invoke, targetDeviceId, { force: true }) : Promise.resolve(),
      nextStatusEligible ? probeMobileRemoteDesktopSessions(link.invoke, targetDeviceId, { force: true }) : Promise.resolve(),
      nextStatusEligible ? probeMobileWolProxy(link.invoke, targetDeviceId, { force: true, readPeer: readWolPeer }) : Promise.resolve(),
      nextOfflineProxies.length > 0
        ? probeMobileWolProxies(link.invoke, nextOfflineProxies, { force: true, readPeer: readWolPeer })
        : Promise.resolve(),
      nextUpdateEligible
        ? probeMobilePeerUpdate(link.invoke, targetDeviceId, {
            force: true,
            observedVersion: targetDevice?.appVersion,
          })
        : Promise.resolve(),
    ]);
  }, [canOpen, device, deviceId, link.getPresenceAvailability, link.invoke, readWolPeer]);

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

  const forceStopRemoteDesktop = useCallback(
    async (options?: { peerDeviceId?: string; lockScreen?: boolean }): Promise<MobileRemoteDesktopActionResult> => {
      if (!deviceId || !statusEligible || !activeOnlineRef.current) {
        return { ok: false, code: 'DESKTOP_UNAVAILABLE' };
      }
      const result = await forceStopMobileRemoteDesktop(link.invoke, deviceId, options);
      if (result.ok) {
        void probeMobileRemoteDesktopSessions(link.invoke, deviceId, { force: true });
      }
      return result;
    },
    [deviceId, link.invoke, statusEligible],
  );

  const lockRemoteScreen = useCallback((): Promise<MobileRemoteDesktopActionResult> => {
    if (!deviceId || !statusEligible || !activeOnlineRef.current) {
      return Promise.resolve({ ok: false, code: 'DESKTOP_UNAVAILABLE' });
    }
    return lockMobileRemoteDesktopScreen(link.invoke, deviceId);
  }, [deviceId, link.invoke, statusEligible]);

  const triggerRemotePower = useCallback(
    (action: WolPowerAction): Promise<MobileWolPowerResult> => {
      if (!deviceId || !statusEligible || !activeOnlineRef.current) {
        return Promise.resolve({ ok: false, errorCode: 'WOL_UNAVAILABLE' });
      }
      return requestMobileRemotePower(link.invoke, deviceId, action);
    },
    [deviceId, link.invoke, statusEligible],
  );

  const wakeOfflineDevice = useCallback(
    (proxyDeviceIds: readonly string[]): Promise<MobileWolWakeResult> => {
      if (!deviceId || !activeOnlineRef.current) {
        return Promise.resolve({ ok: false, errorCode: 'WOL_UNAVAILABLE' });
      }
      return wakeMobileOfflineDevice(link.invoke, deviceId, proxyDeviceIds);
    },
    [deviceId, link.invoke],
  );

  return {
    statusEligible,
    updateEligible,
    peerAvailable,
    statusEntry,
    remoteSessionEntry,
    remoteSessions,
    wolProxyEntry,
    remotePowerActions,
    wolTarget,
    updateEntry,
    updatePolicy: updateEligible && activeOnline ? policies.get(deviceId) : undefined,
    saveUpdatePolicy,
    refreshingStatus,
    refreshStatus,
    checkUpdate,
    refreshAll,
    startUpdate,
    forceStopRemoteDesktop,
    lockRemoteScreen,
    triggerRemotePower,
    wakeOfflineDevice,
  };
}
