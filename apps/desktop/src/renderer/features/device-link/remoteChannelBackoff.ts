import { extractIpcError } from '@/utils/ipcError';
import { remoteProjectsStore } from './remoteProjectsStore';

const UNSUPPORTED_CHANNEL_BACKOFF_MS = 10 * 60_000;

const SESSION_LIST_CHANNEL = 'local-db:sessions:list';

const PERMANENT_REMOTE_REJECTION_CODES: ReadonlySet<string> = new Set([
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_REMOTE_DISABLED',
  'DEVICE_LINK_VERSION_MISMATCH',
]);

const unsupportedChannelsByDevice = new Map<string, { lifecycleEpoch: number; at: number }>();
const sessionSyncResumeGenerations = new Map<string, number>();

function unsupportedChannelKey(deviceId: string, channel: string): string {
  return `${deviceId}\0${channel}`;
}

export function isRemoteChannelBackedOff(deviceId: string, channel: string, lifecycleEpoch: number): boolean {
  const key = unsupportedChannelKey(deviceId, channel);
  const entry = unsupportedChannelsByDevice.get(key);
  if (!entry) return false;
  if (entry.lifecycleEpoch !== lifecycleEpoch || Date.now() - entry.at >= UNSUPPORTED_CHANNEL_BACKOFF_MS) {
    unsupportedChannelsByDevice.delete(key);
    return false;
  }
  return true;
}

export function markRemoteChannelUnsupported(deviceId: string, channel: string, lifecycleEpoch: number): void {
  unsupportedChannelsByDevice.set(unsupportedChannelKey(deviceId, channel), {
    lifecycleEpoch,
    at: Date.now(),
  });
}

export function isPermanentRemoteRejection(error: unknown): boolean {
  return PERMANENT_REMOTE_REJECTION_CODES.has(extractIpcError(error)?.code ?? '');
}

export function remoteSessionSyncResumeGeneration(deviceId: string): number {
  return sessionSyncResumeGenerations.get(deviceId) ?? 0;
}

export function pauseRemoteSessionSync(deviceId: string): void {
  markRemoteChannelUnsupported(
    deviceId,
    SESSION_LIST_CHANNEL,
    remoteProjectsStore.getDeviceLifecycleEpoch(deviceId),
  );
}

export function recordRemoteSessionListRejection(deviceId: string, error: unknown, resumeGeneration: number): void {
  if (!isPermanentRemoteRejection(error)) return;
  if (remoteSessionSyncResumeGeneration(deviceId) !== resumeGeneration) return;
  pauseRemoteSessionSync(deviceId);
}

export function resumeRemoteSessionSync(deviceId: string): void {
  unsupportedChannelsByDevice.delete(unsupportedChannelKey(deviceId, SESSION_LIST_CHANNEL));
  sessionSyncResumeGenerations.set(deviceId, remoteSessionSyncResumeGeneration(deviceId) + 1);
}

export function isRemoteSessionSyncPaused(deviceId: string): boolean {
  return isRemoteChannelBackedOff(
    deviceId,
    SESSION_LIST_CHANNEL,
    remoteProjectsStore.getDeviceLifecycleEpoch(deviceId),
  );
}

export function remoteSessionSyncPauseRemainingMs(deviceId: string): number {
  if (!isRemoteSessionSyncPaused(deviceId)) return 0;
  const entry = unsupportedChannelsByDevice.get(unsupportedChannelKey(deviceId, SESSION_LIST_CHANNEL));
  return entry ? Math.max(0, UNSUPPORTED_CHANNEL_BACKOFF_MS - (Date.now() - entry.at)) : 0;
}
