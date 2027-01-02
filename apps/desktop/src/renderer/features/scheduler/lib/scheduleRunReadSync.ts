import { confirmLocalRead, runKey } from '@/lib/unreadSnapshot';
import {
  formatRemoteError,
  isAccessRevokedRemoteError,
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  refreshRemoteScheduleMirror,
  type RefreshResult,
} from '../../device-link/refreshRemoteSessions';
import { remoteProjectsStore } from '../../device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '../../device-link/unresponsiveDevicesStore';

type Listener = () => void;
type DeviceListener = (deviceId: string | null) => void;

const listeners = new Set<Listener>();
const deviceListeners = new Set<DeviceListener>();

export function subscribeScheduleRunReadSync(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeDeviceScheduleRunReadSync(listener: DeviceListener): () => void {
  deviceListeners.add(listener);
  return () => {
    deviceListeners.delete(listener);
  };
}

function emitLocal(): void {
  for (const listener of [...listeners]) listener();
  for (const listener of [...deviceListeners]) listener(null);
}

function emitRemote(deviceId: string): void {
  for (const listener of [...deviceListeners]) listener(deviceId);
}

export type RemoteScheduleRefreshFailure = Exclude<RefreshResult, 'ok'>;

export interface MarkScheduleRunsReadResult {
  processed: string[];
  failed: string[];
  firstError?: string;
  refreshResult?: RemoteScheduleRefreshFailure;
}

const REMOTE_SCHEDULE_REVOKED_ERROR_RE = /\b(?:DEVICE_LINK_ACCESS_REVOKED|ACCESS_REVOKED)\b/;
const REMOTE_SCHEDULE_UNREACHABLE_ERROR_RE =
  /\b(?:DEVICE_UNRESPONSIVE|DEVICE_LINK_DEVICE_UNRESPONSIVE|DEVICE_LINK_TIMEOUT|INVOKE_TIMEOUT|DEVICE_LINK_DEVICE_OFFLINE|DEVICE_OFFLINE|DEVICE_LINK_NOT_CONNECTED|NOT_CONNECTED|LINK_NOT_OPEN|PEER_RESET|DEVICE_LINK_BUSY|BACKPRESSURE)\b/;

function parseRemoteScheduleRefreshFailure(error: string | undefined): RemoteScheduleRefreshFailure | undefined {
  if (!error) return undefined;
  const match = /^Remote schedule refresh: (superseded|gave-up|revoked)$/.exec(error);
  if (match) return match[1] as RemoteScheduleRefreshFailure;
  if (REMOTE_SCHEDULE_REVOKED_ERROR_RE.test(error)) return 'revoked';
  if (REMOTE_SCHEDULE_UNREACHABLE_ERROR_RE.test(error)) return 'gave-up';
  return undefined;
}

export function formatScheduleReadSyncError(
  t: (key: string, options?: Record<string, unknown>) => string,
  result: Pick<MarkScheduleRunsReadResult, 'failed' | 'firstError' | 'refreshResult'>,
): string {
  const refresh = result.refreshResult ?? parseRemoteScheduleRefreshFailure(result.firstError);
  if (refresh === 'superseded') return t('ccAgent.layout.markAllReadRefreshReason.superseded');
  if (refresh === 'gave-up') return t('ccAgent.layout.markAllReadRefreshReason.gaveUp');
  if (refresh === 'revoked') return t('ccAgent.layout.markAllReadRefreshReason.revoked');
  return result.firstError ?? result.failed[0] ?? String(result.failed.length);
}

function isRetryableRemoteScheduleReadError(error: unknown): boolean {
  return isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error);
}

function shouldSkipRemoteScheduleMirrorRefresh(error: unknown): boolean {
  if (isRetryableRemoteScheduleReadError(error) || isAccessRevokedRemoteError(error)) return true;
  const text = formatRemoteError(error);
  return text.includes('REMOTE_DISABLED') || text.includes('CHANNEL_NOT_ALLOWED');
}

export async function markScheduleRunsReadAndSync(
  runIds: readonly string[],
  deviceId?: string,
): Promise<MarkScheduleRunsReadResult> {
  const owner = getDataOwnerGeneration();
  const processed: string[] = [];
  const failed: string[] = [];
  const failedReasons: unknown[] = [];
  let firstError: string | undefined;
  let refreshResult: RemoteScheduleRefreshFailure | undefined;
  let queuedPendingReplay = false;
  const flushSeqBefore = deviceId ? getDeviceFlushSeq(deviceId) : 0;
  if (runIds.length > 0) {
    if (deviceId) {
      remoteProjectsStore.markScheduleRunsReadOptimistically(deviceId, runIds);
    }
    const results = await Promise.allSettled(
      runIds.map((runId) => deviceId
        ? window.electronAPI.deviceLink.invoke(deviceId, 'maker:schedule:mark-run-read', [runId])
        : window.electronAPI.maker.schedule.markRunRead(runId)),
    );
    const sameOwner = isDataOwnerGenerationCurrent(owner);
    results.forEach((result, index) => {
      const runId = runIds[index];
      if (runId === undefined) return;
      if (result.status === 'fulfilled') {
        processed.push(runId);
        if (!deviceId && sameOwner) confirmLocalRead(runKey(runId));
        if (deviceId && sameOwner) remoteProjectsStore.confirmScheduleRunRead(deviceId, runId);
        return;
      }
      failedReasons.push(result.reason);
      if (deviceId && sameOwner) {
        if (isRetryableRemoteScheduleReadError(result.reason)) {
          remoteProjectsStore.markScheduleRunsReadOptimistically(deviceId, [runId], { pendingReplay: true });
          queuedPendingReplay = true;
        } else {
          remoteProjectsStore.revertScheduleRunRead(deviceId, runId);
        }
      }
      failed.push(runId);
      if (firstError === undefined) {
        firstError = result.reason instanceof Error ? result.reason.message : String(result.reason);
      }
    });
    if (deviceId && sameOwner && queuedPendingReplay) {
      if (inFlightRemoteScheduleReadFlushes.has(deviceId)) {
        rerunPendingScheduleReadFlushes.add(deviceId);
      } else if (getDeviceFlushSeq(deviceId) !== flushSeqBefore && !unresponsiveDevicesStore.has(deviceId)) {
        void flushPendingRemoteScheduleRunReads(deviceId);
      }
    }
  }
  if (deviceId) {
    if (!isDataOwnerGenerationCurrent(owner)) {
      return firstError === undefined ? { processed, failed } : { processed, failed, firstError };
    }
    const skipMirrorRefresh =
      runIds.length > 0 &&
      processed.length === 0 &&
      failedReasons.length === runIds.length &&
      failedReasons.every(shouldSkipRemoteScheduleMirrorRefresh);
    try {
      if (!skipMirrorRefresh) {
        let refresh = await refreshRemoteScheduleMirror(deviceId, {
          background: false,
          includeBindings: false,
          maxAttempts: 3,
          maxTimeoutAttempts: 1,
        });
        if (refresh.result === 'superseded' && remoteProjectsStore.getDeviceIds().includes(deviceId)) {
          refresh = await refreshRemoteScheduleMirror(deviceId, {
            background: false,
            includeBindings: false,
            maxAttempts: 3,
            maxTimeoutAttempts: 1,
          });
        }
        if (refresh.result !== 'ok' && firstError === undefined) {
          const { error } = refresh;
          firstError = error === undefined
            ? refresh.result === 'gave-up' ? 'DEVICE_UNRESPONSIVE' : `Remote schedule refresh: ${refresh.result}`
            : error instanceof Error ? error.message : String(error);
          refreshResult = refresh.result;
        }
      }
    } catch (error) {
      firstError ??= error instanceof Error ? error.message : String(error);
    } finally {
      emitRemote(deviceId);
    }
  } else emitLocal();
  if (firstError === undefined) return { processed, failed };
  return refreshResult === undefined
    ? { processed, failed, firstError }
    : { processed, failed, firstError, refreshResult };
}

const inFlightRemoteScheduleReadFlushes = new Map<string, Promise<void>>();
const rerunPendingScheduleReadFlushes = new Set<string>();
const deviceFlushSeq = new Map<string, number>();

subscribeDataOwnerGeneration(() => {
  deviceFlushSeq.clear();
  rerunPendingScheduleReadFlushes.clear();
});

function getDeviceFlushSeq(deviceId: string): number {
  return deviceFlushSeq.get(deviceId) ?? 0;
}

function bumpDeviceFlushSeq(deviceId: string): void {
  deviceFlushSeq.set(deviceId, getDeviceFlushSeq(deviceId) + 1);
}

export function flushPendingRemoteScheduleRunReads(deviceId: string): Promise<void> {
  if (!deviceId || unresponsiveDevicesStore.has(deviceId)) return Promise.resolve();
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return Promise.resolve();
  bumpDeviceFlushSeq(deviceId);
  const existing = inFlightRemoteScheduleReadFlushes.get(deviceId);
  if (existing) return existing;
  const owner = getDataOwnerGeneration();
  const pendingRunIds = remoteProjectsStore.getPendingScheduleRunReads(deviceId);
  if (pendingRunIds.length === 0) return Promise.resolve();
  const run = (async () => {
    const results = await Promise.allSettled(
      pendingRunIds.map((runId) => invoke(deviceId, 'maker:schedule:mark-run-read', [runId])),
    );
    if (!isDataOwnerGenerationCurrent(owner)) return;
    let progressed = false;
    results.forEach((result, index) => {
      const runId = pendingRunIds[index];
      if (runId === undefined) return;
      if (result.status === 'fulfilled') {
        remoteProjectsStore.confirmScheduleRunRead(deviceId, runId);
        progressed = true;
      } else if (!isRetryableRemoteScheduleReadError(result.reason)) {
        remoteProjectsStore.revertScheduleRunRead(deviceId, runId);
      }
    });
    if (progressed && isDataOwnerGenerationCurrent(owner)) {
      await refreshRemoteScheduleMirror(deviceId).catch(() => undefined);
      if (isDataOwnerGenerationCurrent(owner)) {
        emitRemote(deviceId);
      }
    }
  })().finally(() => {
    if (inFlightRemoteScheduleReadFlushes.get(deviceId) === run) {
      inFlightRemoteScheduleReadFlushes.delete(deviceId);
      if (
        rerunPendingScheduleReadFlushes.delete(deviceId) &&
        isDataOwnerGenerationCurrent(owner) &&
        !unresponsiveDevicesStore.has(deviceId) &&
        remoteProjectsStore.getPendingScheduleRunReads(deviceId).length > 0
      ) {
        void flushPendingRemoteScheduleRunReads(deviceId);
      }
    }
  });
  inFlightRemoteScheduleReadFlushes.set(deviceId, run);
  return run;
}

export async function markScheduleRunReadAndSync(
  runId: string,
  deviceId?: string | null,
): Promise<void> {
  await markScheduleRunsReadAndSync([runId], deviceId ?? undefined);
}

export async function markAllScheduleRunsReadAndSync(): Promise<number> {
  try {
    return await window.electronAPI.maker.schedule.markAllRunsRead();
  } finally {
    emitLocal();
  }
}
