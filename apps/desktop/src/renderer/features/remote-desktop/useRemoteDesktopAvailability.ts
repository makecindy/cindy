import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListRequestState,
} from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { useIsSecondaryWindowWaitingForAssignment } from '@/lib/secondaryWindow';
import {
  CHECK_INTERRUPTED,
  getRemoteDesktopProbeHub,
  OFFLINE,
  remoteDesktopAvailabilityError,
  remoteDesktopDirectoryBlockedReason,
  remoteDesktopProbeFingerprint,
  remoteDesktopUnavailableReason,
  RETRYABLE_PROBE_REASONS,
  type CachedRemoteDesktopCapabilities,
  type RemoteDesktopProbeReachability,
} from './remoteDesktopProbeCache';

export { remoteDesktopAvailabilityError, remoteDesktopUnavailableReason };

function subscribeInert(): () => void {
  return () => {};
}

function getNullCapabilities(): CachedRemoteDesktopCapabilities | null {
  return null;
}

function getZeroEpoch(): number {
  return 0;
}

function getReachable(): RemoteDesktopProbeReachability {
  return 'reachable';
}

function reachabilityUnavailableReason(
  reachability: RemoteDesktopProbeReachability,
): string | null {
  switch (reachability) {
    case 'stopped':
    case 'peer-reset':
      return CHECK_INTERRUPTED;
    case 'peer-offline':
      return OFFLINE;
    case 'peer-remote-disabled':
      return 'remoteDesktop.remoteDisabled';
    case 'peer-desktop-disabled':
      return 'remoteDesktop.disabled';
    case 'peer-control-disabled':
      return 'remoteDesktop.shortcut.controlDisabled';
    case 'reachable':
    case 'hydrating':
    case 'connecting':
      return null;
  }
}

export function useRemoteDesktopAvailability(deviceId: string) {
  const waitingForAssignment = useIsSecondaryWindowWaitingForAssignment();
  const devices = useDeviceLinkDeviceList();
  const { status: directoryStatus } = useDeviceLinkDeviceListRequestState();
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  const unresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
  );
  const device = devices?.find((entry) => entry.deviceId === deviceId);
  const blockedReason = remoteDesktopDirectoryBlockedReason(deviceId, device, revoked, unresponsive, {
    missingDeviceReason: directoryStatus === 'loading' ? null : 'remoteDesktop.shortcut.checkFailed',
  });
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const fingerprint =
    !waitingForAssignment && device && !blockedReason ? remoteDesktopProbeFingerprint(device) : null;
  const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  const hub = useMemo(
    () => (waitingForAssignment ? null : getRemoteDesktopProbeHub(api)),
    [api, owner, waitingForAssignment],
  );
  const subscribeHub = hub?.subscribe ?? subscribeInert;
  const snapshot = useSyncExternalStore(
    subscribeHub,
    () => hub?.getCapabilitySnapshot(deviceId) ?? getNullCapabilities(),
    getNullCapabilities,
  );
  const expired = snapshot === 'expired';
  const cached = expired ? null : snapshot;
  const resetEpoch = useSyncExternalStore(
    subscribeHub,
    () => hub?.getResetEpoch(deviceId) ?? getZeroEpoch(),
    getZeroEpoch,
  );
  const reachability = useSyncExternalStore(
    subscribeHub,
    () => hub?.getDeviceReachability(deviceId) ?? getReachable(),
    getReachable,
  );
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    if (!hub) return;
    const currentReachability = hub.getDeviceReachability(deviceId);
    if (currentReachability !== 'reachable' && currentReachability !== 'peer-reset') return;
    hub.invalidateDevice(deviceId);
    setAttempt((value) => value + 1);
  }, [hub, deviceId]);

  useEffect(() => {
    if (!hub || waitingForAssignment) return;
    if (blockedReason) {
      hub.clearDeviceForBlockedReason(deviceId, blockedReason);
      return;
    }
    if (reachability !== 'reachable' || !fingerprint) return;
    const currentCached = hub.getCachedCapabilities(deviceId);
    if (
      currentCached &&
      currentCached.fingerprint === fingerprint &&
      currentCached.resetEpoch === hub.getResetEpoch(deviceId)
    ) {
      return;
    }
    let current = true;
    void Promise.resolve().then(() => {
      if (!current || hub.getDeviceReachability(deviceId) !== 'reachable') return;
      void hub.probeCapabilities(deviceId, fingerprint);
    });
    return () => {
      current = false;
    };
  }, [hub, waitingForAssignment, blockedReason, reachability, deviceId, fingerprint, resetEpoch, attempt, expired]);

  const retainedDuringRenewal =
    !device &&
    directoryStatus === 'loading' &&
    !blockedReason &&
    reachability === 'reachable' &&
    cached !== null &&
    cached.deviceId === deviceId &&
    cached.resetEpoch === resetEpoch;
  const matchedChecked =
    reachability === 'reachable' &&
    fingerprint !== null &&
    cached !== null &&
    cached.fingerprint === fingerprint &&
    cached.resetEpoch === resetEpoch
      ? cached
      : retainedDuringRenewal
        ? cached
        : null;
  const reachabilityReason = reachabilityUnavailableReason(reachability);
  const reason = blockedReason ?? reachabilityReason ?? matchedChecked?.reason ?? null;
  const available = !blockedReason && reachability === 'reachable' && matchedChecked?.reason === null;
  return {
    checking: !reason && matchedChecked === null,
    available,
    prepare: () => {
      if (available && window.electronAPI?.platform === 'win32')
        void window.electronAPI.prepareRemoteDesktop?.().catch(() => {});
    },
    reason,
    retryable:
      !blockedReason &&
      !waitingForAssignment &&
      (reachability === 'peer-reset' ||
        (reachability === 'reachable' &&
          matchedChecked !== null &&
          RETRYABLE_PROBE_REASONS.has(matchedChecked.reason ?? ''))),
    retry,
    markUnavailable: (error: unknown) => {
      if (!hub || !matchedChecked) return;
      hub.markCapabilitiesUnavailable(matchedChecked, error);
    },
  };
}
