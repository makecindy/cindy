import { isSharedTaskPeer, type DeviceLinkConnectionIssue } from '@cindy/device-link';
import {
  isDeviceUnresponsiveRemoteError,
  isPeerAppNotRunningError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import type { HomeDeviceConnectionState } from '@/session/homeDeviceSync';
import { isExpoAndroidDnsFailure } from '@/api/expoAndroidDnsFailure';

export function isBlockingConnectionIssue(
  issue: Pick<DeviceLinkConnectionIssue, 'kind'> | null | undefined,
): boolean {
  return issue != null && issue.kind !== 'unstable' && issue.kind !== 'replaced';
}

export function isOptimisticConnectionError(error: string | null | undefined): boolean {
  if (!error) return false;
  return error.includes('SESSION_REFERENCE_OFFLINE')
    || error.includes('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE')
    || error.includes('SYNC_TIMEOUT')
    || error.includes('MODEL_VISIBILITY_NOT_READY')
    || isExpoAndroidDnsFailure(error)
    || isTransientRemoteError(error)
    || isDeviceUnresponsiveRemoteError(error);
}

function isVisibleConnectionError(error: string): boolean {
  return isPeerAppNotRunningError(error) || !isOptimisticConnectionError(error);
}

export function resolveConnectionBannerVisibility(input: {
  offline: boolean;
  connecting?: boolean;
  offlineLongEnough: boolean;
  hasError: boolean;
  hasIssue: boolean;
  hasUnstableIssue: boolean;
  deviceUnresponsive: boolean;
}): boolean {
  return (input.offline && input.hasIssue)
    || (!input.offline && input.hasError);
}

export function resolveConnectionBannerSyncActionVisibility(input: {
  online: boolean;
  hasActiveIssue: boolean;
  deviceUnresponsive: boolean;
  hasRequestError: boolean;
  requestErrorAutoRecovering: boolean;
}): boolean {
  return input.online
    && !input.hasActiveIssue
    && !input.deviceUnresponsive
    && input.hasRequestError
    && !input.requestErrorAutoRecovering;
}

export type HomeDeviceFailure = { deviceId: string; deviceName: string; error: string };
export type HomeConnectionError = string | HomeDeviceFailure | HomeDeviceFailure[] | null;

export function resolveHomeDeviceDisconnected(
  devices: readonly { deviceId: string | null; sessionCount: number; available: boolean }[],
  selectedDeviceId: string | null,
  connecting: boolean,
): boolean {
  if (connecting) return false;
  const scoped = devices.filter((device) => device.deviceId !== null
    && !isSharedTaskPeer(device.deviceId)
    && (!selectedDeviceId || device.deviceId === selectedDeviceId));
  return scoped.some((device) => device.sessionCount > 0)
    && !scoped.some((device) => device.available);
}

export function resolveHomeConnectionFeedback(
  error: HomeConnectionError,
  recoveringDeviceIds: ReadonlySet<string>,
  describe: (error: string) => string | null = (error) => error,
) {
  const failures = error === null ? [] : typeof error === 'string'
    ? [{ deviceId: '', deviceName: '', error }] : Array.isArray(error) ? error : [error];
  const manualFailures = failures.filter((failure) => !recoveringDeviceIds.has(failure.deviceId)
    && !isOptimisticConnectionError(failure.error));
  return {
    error: manualFailures.slice(0, 2).map((failure) => {
      const message = describe(failure.error);
      return failure.deviceName ? `${failure.deviceName}: ${message}` : message;
    }).join('；') || null,
    deviceRecovery: recoveringDeviceIds.size > 0 && manualFailures.length === 0,
  };
}

export function resolveHomeAppNotRunningDeviceId(
  deviceIds: readonly string[],
  connectionStates: Readonly<Record<string, HomeDeviceConnectionState>>,
  unresponsiveDeviceIds: ReadonlySet<string>,
): string | null {
  const allClosed = deviceIds.every((id) => connectionStates[id] === 'appNotRunning' && !unresponsiveDeviceIds.has(id));
  return allClosed ? deviceIds[0] ?? null : null;
}

export function resolveEffectiveConnectionError(
  error: string | null,
  deviceUnresponsive: boolean,
): string | null {
  if (error && !deviceUnresponsive && error.includes('DEVICE_UNRESPONSIVE')) return null;
  return error;
}

export function resolveVisibleConnectionError(
  error: string | null,
  deviceUnresponsive: boolean,
): string | null {
  const effective = resolveEffectiveConnectionError(error, deviceUnresponsive);
  return effective && isVisibleConnectionError(effective) ? effective : null;
}
