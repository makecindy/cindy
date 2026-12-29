import { isSharedTaskPeer } from '@cindy/device-link';
import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useInboxArchiveAction } from '@/features/cc-agent/hooks/useInboxArchiveAction';
import { useSessionLifecycleActions } from '@/features/cc-agent/hooks/useSessionLifecycleActions';
import { canQueueOfflineSessionArchive, hasQueuedOfflineArchive } from '@/features/cc-agent/lib/offlineSessionArchive';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import { isEmptyDraftSession } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { markCompletedTaskHandled } from '@/features/cc-agent/lib/taskInboxCompletion';
import type { Session } from '@/lib/ccAgent.types';
import { isArchivedOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import type { SessionStatusWriteTarget } from '@/lib/sessionService';
import { toast } from '@/lib/toast';

export function canToggleTaskArchive(session: Session): boolean {
  if (isSharedTaskPeer(session.deviceLinkDeviceId ?? '')) return false;
  const offline = isRemoteSessionWriteBlocked(session);
  if (session.status === 'archived') {
    return !isArchivedOrcaWorkerSession(session) && (!offline || hasQueuedOfflineArchive(session));
  }
  if (isHandledCompletedTask(session)) {
    return !offline;
  }
  return session.status === 'active' && !isEmptyDraftSession(session) &&
    (!offline || canQueueOfflineSessionArchive(session));
}

export function useBotInboxArchive() {
  const { t } = useTranslation();
  const applyArchive = useInboxArchiveAction(useSessionLifecycleActions({ includeArchived: 'all' }));

  return useCallback(async (session: Session) => {
    const owner = getDataOwnerGeneration();
    const { id: sessionId, deviceLinkDeviceId } = session;
    if (isHandledCompletedTask(session)) {
      if (!(await markCompletedTaskHandled(sessionId, session, true)) && isDataOwnerGenerationCurrent(owner)) {
        toast.error(t('ccAgent.sidebar.unarchiveFailed'));
      }
      return;
    }
    const statusWriteTarget: SessionStatusWriteTarget =
      deviceLinkDeviceId ? { kind: 'device-link', deviceId: deviceLinkDeviceId } : { kind: 'local' };
    const action = session.status === 'archived' ? 'unarchive' : 'archive';
    const input = { sessionId, session, statusWriteTarget, activeSessionId: sessionId };
    const result = await applyArchive({ ...input, action });
    if (result === 'handled' && !canQueueOfflineSessionArchive(session) && isDataOwnerGenerationCurrent(owner)) {
      toast.info(t('shortcuts.toast.taskArchived'), {
        duration: 5000,
        action: {
          label: t('shortcuts.toast.undo'),
          onClick: () => {
            if (isDataOwnerGenerationCurrent(owner)) void applyArchive({ ...input, action: 'unarchive' });
          },
        },
      });
    }
  }, [applyArchive, t]);
}
