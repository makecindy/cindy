import { PEER_NOT_REACHED_MESSAGE, isScopedPeer } from '@cindy/device-link';
import { appNotRunningTarget } from '@cindy/maker-shared/device-link-contract';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { appNotRunningDevicesStore } from './appNotRunningDevicesStore';
import { remoteProjectsStore } from './remoteProjectsStore';

const UNSUPPORTED_CHANNEL_BACKOFF_MS = 10 * 60_000;

const SESSION_LIST_CHANNEL = 'local-db:sessions:list';

const PERMANENT_REMOTE_REJECTION_CODES: ReadonlySet<string> = new Set([
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_REMOTE_DISABLED',
  'DEVICE_LINK_VERSION_MISMATCH',
]);

const STEADY_PEER_UPSTREAM_UNAVAILABLE_MARKERS = [
  'CINDY_UPSTREAM_DISCONNECTED',
  'REMOTE_DAEMON_STOPPED',
] as const;

const PEER_UPGRADING_MARKERS = [
  'CINDY_APP_UPGRADING',
  'CINDY_DAEMON_UPGRADING',
] as const;

const NON_UPSTREAM_DISCONNECT_MARKERS = [
  'REMOTE_DISABLED',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'DEVICE_LINK_CONTROL_DISABLED',
] as const;

export interface PeerUpstreamAttemptFence {
  owner: DataOwnerGeneration;
  lifecycleEpoch: number;
  generation: number;
  sentOrder: number;
}

const unsupportedChannelsByDevice = new Map<string, { lifecycleEpoch: number; at: number }>();
const sessionSyncResumeGenerations = new Map<string, number>();
const peerUpstreamDisconnectedByDevice = new Map<
  string,
  { owner: DataOwnerGeneration; lifecycleEpoch: number; generation: number }
>();
const peerUpstreamGenerations = new Map<string, number>();
let peerUpstreamGenerationSeq = 0;
let peerUpstreamFloor = 0;
const latestAppReplySentOrders = new Map<string, number>();
let appRequestSentSeq = 0;
let appReplyFloor = 0;

function errorCodeAndMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error ?? '');
  return code ? `${code} ${message}` : message;
}

export function isPeerUpstreamDisconnectedError(error: unknown): boolean {
  const text = errorCodeAndMessage(error);
  if (NON_UPSTREAM_DISCONNECT_MARKERS.some((marker) => text.includes(marker))) return false;
  return STEADY_PEER_UPSTREAM_UNAVAILABLE_MARKERS.some((marker) => text.includes(marker));
}

export function isPeerSteadilyUnavailableError(deviceId: string, error: unknown): boolean {
  if (isPeerUpstreamDisconnectedError(error)) return true;
  const ipc = extractIpcError(error);
  return !isScopedPeer(deviceId) && ipc?.code === 'DEVICE_LINK_NOT_CONNECTED'
    && ipc.message.includes(PEER_NOT_REACHED_MESSAGE);
}

export function isPeerUpgradingError(error: unknown): boolean {
  const text = errorCodeAndMessage(error);
  if (NON_UPSTREAM_DISCONNECT_MARKERS.some((marker) => text.includes(marker))) return false;
  return PEER_UPGRADING_MARKERS.some((marker) => text.includes(marker));
}

function currentPeerUpstreamGeneration(deviceId: string): number {
  return Math.max(peerUpstreamGenerations.get(deviceId) ?? 0, peerUpstreamFloor);
}

export function capturePeerUpstreamAttempt(deviceId: string): PeerUpstreamAttemptFence {
  return {
    owner: getDataOwnerGeneration(),
    lifecycleEpoch: remoteProjectsStore.getDeviceLifecycleEpoch(deviceId),
    generation: currentPeerUpstreamGeneration(deviceId),
    sentOrder: ++appRequestSentSeq,
  };
}

function isPeerUpstreamAttemptCurrent(deviceId: string, fence: PeerUpstreamAttemptFence): boolean {
  return isDataOwnerGenerationCurrent(fence.owner)
    && remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) === fence.lifecycleEpoch
    && currentPeerUpstreamGeneration(deviceId) === fence.generation;
}

export function latestAppReplySentOrder(deviceId: string): number {
  return latestAppReplySentOrders.get(deviceId) ?? appReplyFloor;
}

function acceptAppReply(deviceId: string, attempt: PeerUpstreamAttemptFence): boolean {
  if (!isDataOwnerGenerationCurrent(attempt.owner)) return false;
  if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== attempt.lifecycleEpoch) return false;
  if (attempt.sentOrder < latestAppReplySentOrder(deviceId)) return false;
  latestAppReplySentOrders.set(deviceId, attempt.sentOrder);
  return true;
}

const appAnsweredListeners = new Set<(deviceId: string) => void>();

export function subscribeAppAnswered(listener: (deviceId: string) => void): () => void {
  appAnsweredListeners.add(listener);
  return () => { appAnsweredListeners.delete(listener); };
}

function notifyAppAnswered(deviceId: string): void {
  for (const listener of appAnsweredListeners) listener(deviceId);
}

export function noteAppReplySuccess(deviceId: string, attempt: PeerUpstreamAttemptFence): void {
  if (!acceptAppReply(deviceId, attempt)) return;
  appNotRunningDevicesStore.clear(deviceId);
  notifyAppAnswered(deviceId);
}

export function notePermanentRejection(deviceId: string, attempt: PeerUpstreamAttemptFence): void {
  if (acceptAppReply(deviceId, attempt)) appNotRunningDevicesStore.clear(deviceId);
  clearPeerUpstreamBackoff(deviceId);
}

export function noteAppPush(deviceId: string): void {
  clearPeerUpstreamDisconnected(deviceId);
  notifyAppAnswered(deviceId);
}

export function noteAppReplyFailure(deviceId: string, error: unknown, attempt: PeerUpstreamAttemptFence): boolean {
  const target = appNotRunningTarget(error);
  if (!target && !isPeerUpgradingError(error)) return false;
  if (acceptAppReply(deviceId, attempt)) {
    if (target === 'peer') appNotRunningDevicesStore.noteNotRunning(deviceId);
    else appNotRunningDevicesStore.clear(deviceId);
  }
  return target === 'peer';
}

export function recordPeerUpstreamDisconnected(
  deviceId: string,
  error: unknown,
  fence: PeerUpstreamAttemptFence,
  options?: { includeUpgrading?: boolean },
): boolean {
  const matches =
    isPeerSteadilyUnavailableError(deviceId, error)
    || (options?.includeUpgrading === true && isPeerUpgradingError(error));
  if (!matches) return false;
  if (!isPeerUpstreamAttemptCurrent(deviceId, fence)) return false;
  peerUpstreamDisconnectedByDevice.set(deviceId, {
    owner: fence.owner,
    lifecycleEpoch: fence.lifecycleEpoch,
    generation: fence.generation,
  });
  if (acceptAppReply(deviceId, fence)) {
    if (appNotRunningTarget(error) === 'peer') appNotRunningDevicesStore.noteNotRunning(deviceId);
    else appNotRunningDevicesStore.clear(deviceId);
  }
  return true;
}

export function isPeerUpstreamDisconnected(deviceId: string): boolean {
  const entry = peerUpstreamDisconnectedByDevice.get(deviceId);
  if (!entry) return false;
  if (
    !isDataOwnerGenerationCurrent(entry.owner) ||
    remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== entry.lifecycleEpoch ||
    currentPeerUpstreamGeneration(deviceId) !== entry.generation
  ) {
    peerUpstreamDisconnectedByDevice.delete(deviceId);
    return false;
  }
  return true;
}

const upstreamClearedListeners = new Set<(deviceId: string) => void>();

export function subscribePeerUpstreamCleared(listener: (deviceId: string) => void): () => void {
  upstreamClearedListeners.add(listener);
  return () => { upstreamClearedListeners.delete(listener); };
}

export function clearPeerUpstreamDisconnected(deviceId: string, answered?: PeerUpstreamAttemptFence): void {
  if (answered) noteAppReplySuccess(deviceId, answered);
  else {
    latestAppReplySentOrders.set(deviceId, ++appRequestSentSeq);
    appNotRunningDevicesStore.clear(deviceId);
  }
  clearPeerUpstreamBackoff(deviceId);
}

export function clearPeerUpstreamBackoff(deviceId: string): void {
  const wasDisconnected = peerUpstreamDisconnectedByDevice.delete(deviceId);
  peerUpstreamGenerations.set(deviceId, ++peerUpstreamGenerationSeq);
  if (wasDisconnected) {
    for (const listener of upstreamClearedListeners) listener(deviceId);
  }
}

export function clearAllPeerUpstreamDisconnected(): void {
  latestAppReplySentOrders.clear();
  appReplyFloor = ++appRequestSentSeq;
  appNotRunningDevicesStore.clearAll();
  peerUpstreamDisconnectedByDevice.clear();
  peerUpstreamGenerations.clear();
  peerUpstreamFloor = ++peerUpstreamGenerationSeq;
}

subscribeDataOwnerGeneration(() => {
  clearAllPeerUpstreamDisconnected();
});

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
