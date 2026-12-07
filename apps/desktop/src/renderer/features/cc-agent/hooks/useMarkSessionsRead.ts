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
} from '@/features/scheduler/lib/scheduleRunReadSync';
import { getPublishedAutomationScheduleSessionIndex } from './useAutomationScheduleSessionIndex';

const log = createLogger('sessionReadActions');

export function useMarkSessionsRead() {
  const { t } = useTranslation();
  // Marks tasks read: clears their attention, dismisses pending alerts and marks unread
  // automation runs read on the computer that owns them. `announce` shows the read count.
  const markSessionsRead = useCallback(
    async (sessionIds: readonly string[], deviceId: string | undefined, { announce }: { announce: boolean }) => {
      // 远程任务拿不到被控端的 pending-alerts 处置通道，用户显式标已读即按 explicit
      // 清除（对错误提醒同样生效），并经既有已读回执桥接到所属电脑。
      clearSessionAttentionMany([...sessionIds], deviceId ? { intent: 'explicit' } : undefined);
      if (!deviceId) {
        for (const id of sessionIds) invalidateLocalSessionReadFlight(id);
        try {
          const { processed, failed } =
            await window.electronAPI.localDb.sessions.dismissPendingAlerts([...sessionIds]);
          for (const id of sessionIds) invalidateLocalSessionReadFlight(id);
          clearSessionAttentionMany(processed, { intent: 'explicit' });
          if (failed.length > 0) log.warn('some pending alerts were not dismissed', failed);
        } catch (e) {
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
            toast.error(
              announce
                ? t('ccAgent.layout.markAllReadFailed', {
                    error: formatScheduleReadSyncError(t, { failed: [], refreshResult: synced.status }),
                  })
                : t('ccAgent.sidebar.inbox.completeFailed'),
            );
            return false;
          }
          index = synced.index;
        } catch (error) {
          log.warn('remote schedule index read failed', { deviceId, error });
          toast.error(
            announce
              ? t('ccAgent.layout.markAllReadFailed', {
                  error: formatScheduleReadSyncError(t, {
                    failed: [],
                    firstError: error instanceof Error ? error.message : String(error),
                  }),
                })
              : t('ccAgent.sidebar.inbox.completeFailed'),
          );
          return false;
        }
      }
      const unreadRunIds = sessionIds.flatMap(id => index.get(id)?.unreadRunIds ?? []);
      // Remote index was already committed to remoteProjectsStore by readAndSyncRemoteScheduleIndex,
      // so a no-op (including runs already read on another device) needs no second full-index fetch.
      if (unreadRunIds.length === 0) {
        for (const id of sessionIds) invalidateSessionScrollBookmark(id, deviceId);
        return true;
      }
      const { processed, failed, firstError, refreshResult } = await markScheduleRunsReadAndSync(
        unreadRunIds,
        deviceId,
      );
      if (announce && processed.length > 0 && firstError === undefined) {
        toast.success(t('ccAgent.layout.markedAsRead', { count: processed.length }));
      }
      if (failed.length > 0 || firstError !== undefined) {
        log.warn('mark schedule runs read failed', { deviceId, failed, firstError, refreshResult });
        toast.error(
          announce
            ? t('ccAgent.layout.markAllReadFailed', {
                error: formatScheduleReadSyncError(t, { failed, firstError, refreshResult }),
              })
            : t('ccAgent.sidebar.inbox.completeFailed'),
        );
      }
      const succeeded = failed.length === 0 && firstError === undefined;
      if (succeeded) {
        for (const id of sessionIds) invalidateSessionScrollBookmark(id, deviceId);
      }
      return succeeded;
    },
    [t],
  );
  return markSessionsRead;
}
