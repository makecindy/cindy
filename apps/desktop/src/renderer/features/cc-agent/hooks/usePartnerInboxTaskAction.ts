import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { isOfflineArchiveIntent } from '@cindy/maker-shared/offline-inbox-intent';

import {
  getOfflineInboxIntent,
  queueOfflineInboxComplete,
  removeOfflineInboxIntent,
} from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import type * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { archivesWithoutWorktreeNotice, resolveWorktreeRemovalPreflight } from '@/lib/worktreeRemovalWarning';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { readBindingActionState } from '../lib/sessionBindingAction';
import { markCompletedTaskHandled, shouldKeepCompletedTaskActive } from '../lib/taskInboxCompletion';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import { useConfirmTaskArchive } from './useConfirmTaskArchive';
import { useMarkSessionsRead } from './useMarkSessionsRead';
import { useSessionLifecycleActions } from './useSessionLifecycleActions';

export type PartnerInboxTaskActionKind = 'complete' | 'unarchive';

export function usePartnerInboxTaskAction() {
  const { t } = useTranslation();
  const { runSessionAction, unarchiveSession, archiveBlockedByRunning } = useSessionLifecycleActions({
    includeArchived: 'all',
  });
  const confirmTaskArchive = useConfirmTaskArchive();
  const markSessionsRead = useMarkSessionsRead();
  const inflightKeysRef = useRef(new Set<string>());

  return useCallback(
    async (session: Session, action: PartnerInboxTaskActionKind) => {
      const offlineDeviceId = session.deviceLinkDeviceId;
      if (isSharedTaskPeer(offlineDeviceId ?? '')) return;

      const actionKey = `${action}:${sessionRowKey(session)}`;
      if (inflightKeysRef.current.has(actionKey)) return;
      inflightKeysRef.current.add(actionKey);
      try {
        const statusWriteTarget: sessionService.SessionStatusWriteTarget = offlineDeviceId
          ? { kind: 'device-link', deviceId: offlineDeviceId }
          : { kind: 'local' };
        const canHandleOfflineInbox = Boolean(offlineDeviceId) && isRemoteSessionWriteBlocked(session);

        if (action === 'unarchive') {
          if (canHandleOfflineInbox && offlineDeviceId) {
            if (isOfflineArchiveIntent(getOfflineInboxIntent(offlineDeviceId, session.id))) {
              try {
                await removeOfflineInboxIntent(offlineDeviceId, session.id);
              } catch {
                toast.error(t('ccAgent.sidebar.unarchiveFailed'));
              }
              return;
            }
          }
          if (isRemoteSessionWriteBlocked(session)) {
            toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
            return;
          }
          if (isHandledCompletedTask(session)) {
            if (await markCompletedTaskHandled(session.id, session, true)) return 'handled' as const;
            toast.error(t('ccAgent.sidebar.unarchiveFailed'));
            return;
          }
          await unarchiveSession(session.id, statusWriteTarget);
          return;
        }

        if (canHandleOfflineInbox && offlineDeviceId) {
          const rawHostSession =
            remoteProjectsStore
              .getDeviceSessions(offlineDeviceId)
              .find((row) => row.id === session.id) ?? session;
          try {
            await queueOfflineInboxComplete(offlineDeviceId, session.id, rawHostSession);
            return 'handled' as const;
          } catch {
            toast.error(t('ccAgent.sidebar.archiveFailed'));
            return;
          }
        }

        if (isRemoteSessionWriteBlocked(session)) {
          toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
          return;
        }

        if (archiveBlockedByRunning(session.id, session.deviceLinkDeviceId)) return;

        const bindingState = readBindingActionState(session.id, session);
        const blockedByAttachment = async (): Promise<boolean> => {
          const state = await bindingState;
          if (!state || state === 'unbound') return false;
          toast.warning(
            t(
              state === 'attached'
                ? 'ccAgent.sidebar.archiveBlocked.attached'
                : 'newChat.takeoverMask.bindingUnavailable',
            ),
          );
          return true;
        };

        if (await shouldKeepCompletedTaskActive(session.id, session)) {
          if (await blockedByAttachment()) return;
          const read = await markSessionsRead([session.id], session.deviceLinkDeviceId ?? undefined, {
            announce: false,
          });
          if (!read) return;
          if (!(await markCompletedTaskHandled(session.id, session))) {
            toast.error(t('ccAgent.sidebar.inbox.completeFailed'));
            return;
          }
          return 'marked-read' as const;
        }

        const archived = await runSessionAction(session.id, 'archive', {
          activeSessionId: null,
          statusWriteTarget,
          prepareArchive: async (isCurrent) => {
            if (await blockedByAttachment()) return false;
            const preflight = await resolveWorktreeRemovalPreflight(
              session.id,
              session.deviceLinkDeviceId,
            );
            if (!isCurrent()) return false;
            const confirmed = archivesWithoutWorktreeNotice(preflight)
              ? true
              : await confirmTaskArchive(preflight, [], { session });
            if (!confirmed || !isCurrent()) return false;
            if (archiveBlockedByRunning(session.id, session.deviceLinkDeviceId)) return false;
            return confirmed;
          },
        });
        return archived ? ('handled' as const) : undefined;
      } finally {
        inflightKeysRef.current.delete(actionKey);
      }
    },
    [
      archiveBlockedByRunning,
      confirmTaskArchive,
      markSessionsRead,
      runSessionAction,
      t,
      unarchiveSession,
    ],
  );
}
