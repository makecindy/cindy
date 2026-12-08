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

export async function markScheduleRunsReadAndSync(
  runIds: readonly string[],
  deviceId?: string,
): Promise<MarkScheduleRunsReadResult> {
  const processed: string[] = [];
  const failed: string[] = [];
  let firstError: string | undefined;
  let refreshResult: RemoteScheduleRefreshFailure | undefined;
  if (runIds.length > 0) {
    const results = await Promise.allSettled(
      runIds.map((runId) => deviceId
        ? window.electronAPI.deviceLink.invoke(deviceId, 'maker:schedule:mark-run-read', [runId])
        : window.electronAPI.maker.schedule.markRunRead(runId)),
    );
    results.forEach((result, index) => {
      const runId = runIds[index];
      if (runId === undefined) return;
      if (result.status === 'fulfilled') {
        processed.push(runId);
        return;
      }
      failed.push(runId);
      if (firstError === undefined) {
        firstError = result.reason instanceof Error ? result.reason.message : String(result.reason);
      }
    });
  }
  if (deviceId) {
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
