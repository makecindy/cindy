import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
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
import {
  getRemoteDesktopProbeHub,
  remoteDesktopAvailabilityError,
  remoteDesktopProbeFingerprint,
  remoteDesktopUnavailableReason,
  RETRYABLE_PROBE_REASONS,
  type CachedRemoteDesktopCapabilities,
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

export function useRemoteDesktopAvailability(deviceId: string) {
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
  const denied = revoked.has(deviceId);
  const blockedReason = denied
    ? 'remoteDesktop.accessRevoked'
    : !device
      ? directoryStatus === 'loading'
        ? null
        : 'remoteDesktop.shortcut.checkFailed'
      : device.isSelf || isMobilePlatform(device.platform)
        ? 'remoteDesktop.shortcut.unsupported'
        : !device.online
          ? 'remoteDesktop.shortcut.offline'
          : !device.controlEnabled
            ? 'remoteDesktop.shortcut.controlDisabled'
            : !device.remoteControlEnabled
              ? 'remoteDesktop.remoteDisabled'
              : device.remoteDesktopEnabled === false
                ? 'remoteDesktop.disabled'
                : unresponsive.has(deviceId)
                  ? 'remoteDesktop.shortcut.unresponsive'
                  : null;
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const fingerprint = device && !blockedReason ? remoteDesktopProbeFingerprint(device) : null;
  const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  const hub = useMemo(() => getRemoteDesktopProbeHub(api), [api, owner]);
  const cached = useSyncExternalStore(
    hub?.subscribe ?? subscribeInert,
    () => hub?.getCachedCapabilities(deviceId) ?? getNullCapabilities(),
    getNullCapabilities,
  );
  const resetEpoch = useSyncExternalStore(
    hub?.subscribe ?? subscribeInert,
    () => hub?.getResetEpoch(deviceId) ?? getZeroEpoch(),
    getZeroEpoch,
  );
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    if (hub) hub.invalidateDevice(deviceId);
    setAttempt((value) => value + 1);
  }, [hub, deviceId]);

  useEffect(() => {
    if (!hub) return;
    if (blockedReason) {
      hub.invalidateDevice(deviceId);
      return;
    }
    if (!fingerprint) return;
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
      if (!current) return;
      void hub.probeCapabilities(deviceId, fingerprint);
    });
    return () => {
      current = false;
    };
  }, [hub, blockedReason, deviceId, fingerprint, resetEpoch, attempt]);

  const retainedDuringRenewal =
    !device &&
    directoryStatus === 'loading' &&
    !blockedReason &&
    cached !== null &&
    cached.deviceId === deviceId &&
    cached.resetEpoch === resetEpoch;
  const matchedChecked =
    fingerprint !== null &&
    cached !== null &&
    cached.fingerprint === fingerprint &&
    cached.resetEpoch === resetEpoch
      ? cached
      : retainedDuringRenewal
        ? cached
        : null;
  const reason = blockedReason ?? matchedChecked?.reason ?? null;
  return {
    checking: !reason && matchedChecked === null,
    available: !blockedReason && matchedChecked !== null && matchedChecked.reason === null,
    reason,
    retryable:
      !blockedReason &&
      matchedChecked !== null &&
      RETRYABLE_PROBE_REASONS.has(matchedChecked.reason ?? ''),
    retry,
    markUnavailable: (error: unknown) => {
      if (!hub || !fingerprint) return;
      hub.markCapabilitiesUnavailable(deviceId, fingerprint, error);
    },
  };
}
