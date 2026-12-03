import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { REMOTE_DESKTOP_CHANNEL, type RemoteDesktopCapabilities } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { extractIpcError } from '@/utils/ipcError';
import {
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListRequestState,
} from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { isTransientRemoteError } from '@/features/device-link/refreshRemoteSessions';

const CHECK_INTERRUPTED = 'remoteDesktop.shortcut.checkInterrupted';
const OFFLINE = 'remoteDesktop.shortcut.offline';
// Probe outcomes that may change without a presence edge: repeat them when the
// shortcut is revealed instead of keeping a stale failure.
const RETRYABLE_PROBE_REASONS = new Set([CHECK_INTERRUPTED, OFFLINE]);

export function remoteDesktopUnavailableReason(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return 'remoteDesktop.shortcut.checkFailed';
  const caps = value as Partial<RemoteDesktopCapabilities>;
  if (caps.version !== 1) return 'remoteDesktop.upgrade';
  if (typeof caps.enabled !== 'boolean') return 'remoteDesktop.shortcut.checkFailed';
  if (!caps.enabled) return 'remoteDesktop.disabled';
  if (caps.permissions?.screenRecording === 'missing')
    return 'remoteDesktop.shortcut.screenRecordingRequired';
  if (
    !Array.isArray(caps.displays) ||
    !caps.displays.some(
      (display) =>
        display &&
        typeof display.id === 'string' &&
        display.id.length > 0 &&
        Number.isFinite(display.width) &&
        display.width > 0 &&
        Number.isFinite(display.height) &&
        display.height > 0,
    )
  )
    return 'remoteDesktop.shortcut.noDisplay';
  return null;
}

export function remoteDesktopAvailabilityError(error: unknown): string {
  const parsed = extractIpcError(error);
  const code = parsed
    ? parsed.code + ' ' + parsed.message
    : error instanceof Error
      ? error.message
      : '';
  if (code.includes('ACCESS_REVOKED')) return 'remoteDesktop.accessRevoked';
  if (code.includes('CONTROL_DISABLED')) return 'remoteDesktop.shortcut.controlDisabled';
  if (code.includes('REMOTE_DISABLED')) return 'remoteDesktop.remoteDisabled';
  if (code.includes('CHANNEL_NOT_ALLOWED')) return 'remoteDesktop.upgrade';
  if (code.includes('DESKTOP_DISABLED')) return 'remoteDesktop.disabled';
  if (code.includes('PEER_OFFLINE') || code.includes('DEVICE_OFFLINE')) return OFFLINE;
  // A link that is reconnecting, congested or behind an open circuit says
  // nothing about the remote desktop itself; the user can check again.
  if (
    isTransientRemoteError(code) ||
    code.includes('DEVICE_UNRESPONSIVE') ||
    code.includes('DEVICE_LINK_BUSY')
  )
    return CHECK_INTERRUPTED;
  return 'remoteDesktop.shortcut.checkFailed';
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
  // Presence/permission/responsiveness/link-reset changes invalidate a check;
  // hover, directory object refreshes, and routine 30-minute directory budget
  // renewals (list -> null/loading -> same list) do not, except that `retry`
  // repeats a probe the link interrupted. Keep this scoped to the mounted row.
  const version = device?.appVersion ?? '';
  const platform = device?.platform ?? '';
  const remoteDesktopFlag =
    device?.remoteDesktopEnabled === undefined ? '' : String(device.remoteDesktopEnabled);
  const [attempt, setAttempt] = useState(0);
  const [resetEpoch, setResetEpoch] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const probeKey =
    device && !blockedReason
      ? `${deviceId}\0${version}\0${platform}\0${remoteDesktopFlag}\0${resetEpoch}\0${attempt}`
      : null;
  const [checked, setChecked] = useState<{
    deviceId: string;
    key: string;
    resetEpoch: number;
    reason: string | null;
  } | null>(null);
  const checkedRef = useRef(checked);

  // Invalidate any cached probe on real disconnect, directory invalidation, or
  // negative presence edge (even if a quick status/presence flip collapses
  // before React renders an intermediate blocked frame).
  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
    const invalidate = () => {
      if (checkedRef.current === null) return;
      checkedRef.current = null;
      setChecked(null);
      setResetEpoch((value) => value + 1);
    };
    const offStatus = api?.onStatusChanged?.(({ status }) => {
      if (status !== 'online') invalidate();
    });
    const offInvalidated = api?.onDeviceDirectoryInvalidated?.(() => {
      invalidate();
    });
    const offPresence = api?.onPresenceChanged?.((snapshot) => {
      if (snapshot.deviceId !== deviceId) return;
      if (
        !snapshot.online ||
        !snapshot.remoteControlEnabled ||
        snapshot.remoteDesktopEnabled === false ||
        (snapshot.remoteDesktopEnabled === true &&
          checkedRef.current !== null &&
          checkedRef.current.reason !== null)
      ) {
        invalidate();
      }
    });
    return () => {
      offStatus?.();
      offInvalidated?.();
      offPresence?.();
    };
  }, [deviceId]);

  // Probe when an eligible device first appears (or its eligibility epoch
  // genuinely changes), independently of pointer/focus.
  useEffect(() => {
    if (blockedReason) {
      checkedRef.current = null;
      setChecked((prev) => (prev === null ? prev : null));
      return;
    }
    if (!probeKey) return;
    if (checkedRef.current?.key === probeKey) return;
    let current = true;
    void Promise.resolve()
      .then(() =>
        current
          ? window.electronAPI.deviceLink.invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [
              { op: 'capabilities' },
            ])
          : undefined,
      )
      .then((value) => {
        if (!current) return;
        const next = {
          deviceId,
          key: probeKey,
          resetEpoch,
          reason: remoteDesktopUnavailableReason(value),
        };
        checkedRef.current = next;
        setChecked(next);
      })
      .catch((error: unknown) => {
        if (!current) return;
        const next = {
          deviceId,
          key: probeKey,
          resetEpoch,
          reason: remoteDesktopAvailabilityError(error),
        };
        checkedRef.current = next;
        setChecked(next);
      });
    return () => {
      current = false;
    };
  }, [blockedReason, deviceId, probeKey, resetEpoch]);

  const retainedDuringRenewal =
    !device &&
    directoryStatus === 'loading' &&
    !blockedReason &&
    checked !== null &&
    checked.deviceId === deviceId &&
    checked.resetEpoch === resetEpoch;
  const matchedChecked =
    probeKey !== null && checked?.key === probeKey
      ? checked
      : retainedDuringRenewal
        ? checked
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
      if (!probeKey) return;
      const next = {
        deviceId,
        key: probeKey,
        resetEpoch,
        reason: remoteDesktopAvailabilityError(error),
      };
      checkedRef.current = next;
      setChecked(next);
    },
  };
}
