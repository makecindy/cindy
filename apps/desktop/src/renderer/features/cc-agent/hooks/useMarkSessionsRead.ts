import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { refreshPendingAlerts } from '@/hooks/usePendingAlertAttention';
import { createLogger } from '@/lib/logger';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';
import { clearSessionAttentionMany } from '@/lib/sessionAttentionStore';
import { invalidateSessionScrollBookmark } from '@/lib/sessionScrollStore';
import { toast } from '@/lib/toast';
import { readAndSyncRemoteScheduleIndex } from '@/features/device-link/refreshRemoteSessions';
import {
  formatScheduleReadSyncError,
  markScheduleRunsReadAndSync,
  type MarkScheduleRunsReadResult,
} from '@/features/scheduler/lib/scheduleRunReadSync';
import { getPublishedAutomationScheduleSessionIndex } from './useAutomationScheduleSessionIndex';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

const log = createLogger('sessionReadActions');

type ReadFailure = Pick<MarkScheduleRunsReadResult, 'failed' | 'firstError' | 'refreshResult'>;
export type MarkSessionsReadResult =
  | { status: 'stale' }
  | { status: 'settled'; processed: readonly string[]; failure?: ReadFailure };

export const markSessionsReadAndSync = async (
  sessionIds: readonly string[],
  deviceId: string | undefined,
): Promise<MarkSessionsReadResult> => {
  const owner = deviceId ? undefined : getDataOwnerGeneration();
  if (owner && !owner.dataOwnerId) return { status: 'stale' };
  clearSessionAttentionMany(
    [...sessionIds],
    deviceId ? { intent: 'explicit', deviceId } : { releaseManualHold: true },
  );
  if (owner) {
    for (const id of sessionIds) invalidateLocalSessionReadFlight(id);
    try {
      const { processed, failed } =
        await window.electronAPI.localDb.sessions.dismissPendingAlerts([...sessionIds],
          { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
      if (!isDataOwnerGenerationCurrent(owner)) return { status: 'stale' };
      for (const id of sessionIds) invalidateLocalSessionReadFlight(id);
      clearSessionAttentionMany(processed, { intent: 'explicit' });
      if (failed.length > 0) log.warn('some pending alerts were not dismissed', failed);
    } catch (e) {
      if (!isDataOwnerGenerationCurrent(owner)) return { status: 'stale' };
      for (const id of sessionIds) invalidateLocalSessionReadFlight(id);
      log.warn('dismiss pending alerts failed', e);
    }
    void refreshPendingAlerts();
  }
  let index = getPublishedAutomationScheduleSessionIndex();
  if (deviceId) {
    try {
      const synced = await readAndSyncRemoteScheduleIndex(deviceId);
      if (synced.status !== 'ok') {
        log.warn('remote schedule index sync superseded', { deviceId, status: synced.status });
        return { status: 'settled', processed: [], failure: { failed: [], refreshResult: synced.status } };
      }
      index = synced.index;
    } catch (error) {
      log.warn('remote schedule index read failed', { deviceId, error });
      return {
        status: 'settled',
        processed: [],
        failure: { failed: [], firstError: error instanceof Error ? error.message : String(error) },
      };
    }
  }
  const unreadRunIds = sessionIds.flatMap(id => index.get(id)?.unreadRunIds ?? []);
  if (unreadRunIds.length === 0) {
    for (const id of sessionIds) invalidateSessionScrollBookmark(id, deviceId);
    return { status: 'settled', processed: [] };
  }
  const { processed, failed, firstError, refreshResult } = await markScheduleRunsReadAndSync(
    unreadRunIds,
    deviceId,
  );
  if (owner && !isDataOwnerGenerationCurrent(owner)) return { status: 'stale' };
  if (failed.length > 0 || firstError !== undefined) {
    log.warn('mark schedule runs read failed', { deviceId, failed, firstError, refreshResult });
    return { status: 'settled', processed, failure: { failed, firstError, refreshResult } };
  }
  for (const id of sessionIds) invalidateSessionScrollBookmark(id, deviceId);
  return { status: 'settled', processed };
};

export function useMarkSessionsRead() {
  const { t } = useTranslation();
  const markSessionsRead = useCallback(
    async (sessionIds: readonly string[], deviceId: string | undefined, { announce }: { announce: boolean }) => {
      const result = await markSessionsReadAndSync(sessionIds, deviceId);
      if (result.status === 'stale') return false;
      const { processed, failure } = result;
      if (announce && processed.length > 0 && failure?.firstError === undefined) {
        toast.success(t('ccAgent.layout.markedAsRead', { count: processed.length }));
      }
      if (failure) {
        toast.error(
          announce
            ? t('ccAgent.layout.markAllReadFailed', { error: formatScheduleReadSyncError(t, failure) })
            : t('ccAgent.sidebar.inbox.completeFailed'),
        );
      }
      return !failure;
    },
    [t],
  );
  return markSessionsRead;
}
