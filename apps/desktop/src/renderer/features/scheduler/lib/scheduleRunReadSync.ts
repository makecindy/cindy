import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import {
  refreshRemoteScheduleMirror,
  type RefreshResult,
} from '../../device-link/refreshRemoteSessions';
import { remoteProjectsStore } from '../../device-link/remoteProjectsStore';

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

function parseRemoteScheduleRefreshFailure(error: string | undefined): RemoteScheduleRefreshFailure | undefined {
  if (!error) return undefined;
  const match = /^Remote schedule refresh: (superseded|gave-up|revoked)$/.exec(error);
  if (match) return match[1] as RemoteScheduleRefreshFailure;
  if (error.includes('DEVICE_LINK_ACCESS_REVOKED')) return 'revoked';
  if (error.includes('DEVICE_UNRESPONSIVE')) return 'gave-up';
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

export async function markScheduleRunsReadAndSync(
  runIds: readonly string[],
  deviceId?: string,
): Promise<MarkScheduleRunsReadResult> {
  const owner = getDataOwnerGeneration();
  const processed: string[] = [];
  const failed: string[] = [];
  let firstError: string | undefined;
  let refreshResult: RemoteScheduleRefreshFailure | undefined;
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
        if (deviceId && sameOwner) remoteProjectsStore.confirmScheduleRunRead(deviceId, runId);
        return;
      }
      if (deviceId && sameOwner) {
        if (isTransientRemoteError(result.reason)) {
          remoteProjectsStore.markScheduleRunsReadOptimistically(deviceId, [runId], { pendingReplay: true });
        } else {
          remoteProjectsStore.revertScheduleRunRead(deviceId, runId);
        }
      }
      failed.push(runId);
      if (firstError === undefined) {
        firstError = result.reason instanceof Error ? result.reason.message : String(result.reason);
      }
    });
  }
  if (deviceId) {
    if (!isDataOwnerGenerationCurrent(owner)) {
      return firstError === undefined ? { processed, failed } : { processed, failed, firstError };
    }
    try {
      let refresh = await refreshRemoteScheduleMirror(deviceId);
      if (refresh.result === 'superseded' && remoteProjectsStore.getDeviceIds().includes(deviceId)) {
        refresh = await refreshRemoteScheduleMirror(deviceId);
      }
      if (refresh.result !== 'ok' && firstError === undefined) {
        const { error } = refresh;
        firstError = error === undefined
          ? refresh.result === 'gave-up' ? 'DEVICE_UNRESPONSIVE' : `Remote schedule refresh: ${refresh.result}`
          : error instanceof Error ? error.message : String(error);
        refreshResult = refresh.result;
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

export function flushPendingRemoteScheduleRunReads(deviceId: string): Promise<void> {
  if (!deviceId) return Promise.resolve();
  const existing = inFlightRemoteScheduleReadFlushes.get(deviceId);
  if (existing) return existing;
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return Promise.resolve();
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
      } else if (!isTransientRemoteError(result.reason)) {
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
