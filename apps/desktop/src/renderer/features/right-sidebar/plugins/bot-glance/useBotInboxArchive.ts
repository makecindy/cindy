import { isSharedTaskPeer } from '@cindy/device-link';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useInboxArchiveAction } from '@/features/cc-agent/hooks/useInboxArchiveAction';
import { useSessionLifecycleActions } from '@/features/cc-agent/hooks/useSessionLifecycleActions';
import { canQueueOfflineSessionArchive, hasQueuedOfflineArchive } from '@/features/cc-agent/lib/offlineSessionArchive';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import { isEmptyDraftSession } from '@/features/cc-agent/lib/sessionDisplayTitle';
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
  return session.status === 'active' && !isEmptyDraftSession(session) &&
    (!offline || canQueueOfflineSessionArchive(session));
}

export function useBotInboxArchive() {
  const { t } = useTranslation();
  const applyArchive = useInboxArchiveAction(useSessionLifecycleActions({ includeArchived: 'all' }));

  return useCallback(
    async (
      session: Session,
      opts?: { activeSessionId?: string | null },
    ): Promise<boolean> => {
      const owner = getDataOwnerGeneration();
      const { id: sessionId, deviceLinkDeviceId } = session;
      const statusWriteTarget: SessionStatusWriteTarget =
        deviceLinkDeviceId ? { kind: 'device-link', deviceId: deviceLinkDeviceId } : { kind: 'local' };
      const action = session.status === 'archived' ? 'unarchive' : 'archive';
      const activeSessionId = opts && 'activeSessionId' in opts ? opts.activeSessionId : sessionId;
      const input = { sessionId, session, statusWriteTarget, activeSessionId };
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
      return result === 'handled';
    },
    [applyArchive, t],
  );
}
