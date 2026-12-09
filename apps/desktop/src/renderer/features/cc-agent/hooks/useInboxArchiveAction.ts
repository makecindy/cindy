import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { removeOfflineInboxIntent } from '@/features/device-link/offlineInboxIntentsStore';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionStatusWriteTarget } from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { canQueueOfflineSessionArchive, hasQueuedOfflineArchive } from '../lib/offlineSessionArchive';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { readBindingActionState } from '../lib/sessionBindingAction';
import { prepareSessionArchive, useConfirmTaskArchive } from './useConfirmTaskArchive';
import type { useSessionLifecycleActions } from './useSessionLifecycleActions';

interface InboxArchiveOptions {
  sessionId: string;
  action: 'archive' | 'archive-now' | 'unarchive';
  session?: Session;
  statusWriteTarget?: SessionStatusWriteTarget;
  activeSessionId?: string | null;
  attached?: boolean;
  beforeArchive?: () => Promise<boolean>;
}

type InboxLifecycle = Pick<ReturnType<typeof useSessionLifecycleActions>,
  'runSessionAction' | 'unarchiveSession' | 'archiveBlockedByRunning' | 'queueOfflineArchive'>;

async function readInboxArchiveBindingState(sessionId: string, session?: Session) {
  const deviceId = session?.deviceLinkDeviceId;
  if (!deviceId) return readBindingActionState(sessionId, session);
  try {
    const remote = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [sessionId]) as Session | null;
    if (remote?.id === sessionId && typeof remote.imAttached === 'boolean') {
      return remote.imAttached ? 'attached' : 'unbound';
    }
  } catch {
  }
  return 'unavailable';
}

export const createInboxArchiveAction = ({
  runSessionAction, unarchiveSession, archiveBlockedByRunning, queueOfflineArchive, confirmArchive, t,
}: InboxLifecycle & {
  confirmArchive: ReturnType<typeof useConfirmTaskArchive>;
  t: ReturnType<typeof useTranslation>['t'];
}) => async ({
  sessionId, action, session, statusWriteTarget, activeSessionId, attached, beforeArchive,
}: InboxArchiveOptions) => {
  const deviceId = session?.deviceLinkDeviceId;
  const owner = getDataOwnerGeneration();
  const ownerCurrent = () => isDataOwnerGenerationCurrent(owner);
  const offline = canQueueOfflineSessionArchive(session);
  if (action === 'unarchive' && deviceId && hasQueuedOfflineArchive(session)) {
    try {
      await removeOfflineInboxIntent(deviceId, sessionId);
    } catch {
      if (ownerCurrent()) toast.error(t('ccAgent.sidebar.unarchiveFailed'));
    }
    return;
  }
  if (isRemoteSessionWriteBlocked(session) && !(offline && action !== 'unarchive')) {
    toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
    return;
  }
  if (action === 'unarchive') {
    await unarchiveSession(sessionId, statusWriteTarget);
    return;
  }
  if (!offline && archiveBlockedByRunning(sessionId, deviceId)) return;
  if ((!deviceId && attached) || (offline && session?.imAttached === true)) {
    toast.warning(t('ccAgent.sidebar.archiveBlocked.attached'));
    return;
  }
  const bindingBlocked = async () => {
    const state = await readInboxArchiveBindingState(sessionId, session);
    if (!ownerCurrent()) return true;
    if (state === 'unbound') return false;
    toast.warning(t(state === 'attached' ? 'ccAgent.sidebar.archiveBlocked.attached' : 'newChat.takeoverMask.bindingUnavailable'));
    return true;
  };
  if (offline && session) {
    return await queueOfflineArchive(session, activeSessionId) ? 'handled' as const : undefined;
  }
  const archived = await runSessionAction(sessionId, 'archive', {
    activeSessionId,
    ...(statusWriteTarget && { statusWriteTarget }),
    prepareArchive: async (isCurrent) => {
      const stillCurrent = () => ownerCurrent() && isCurrent();
      const confirmed = await prepareSessionArchive({
        sessionId, session, includeSchedules: true, bindingBlocked,
        isCurrent: stillCurrent, confirmArchive,
      });
      if (!confirmed || !stillCurrent() || archiveBlockedByRunning(sessionId, deviceId)) return false;
      if (beforeArchive && !(await beforeArchive())) return false;
      return stillCurrent() ? confirmed : false;
    },
  });
  return archived ? 'handled' as const : undefined;
};

export function useInboxArchiveAction({
  runSessionAction, unarchiveSession, archiveBlockedByRunning, queueOfflineArchive,
}: InboxLifecycle) {
  const { t } = useTranslation();
  const confirmArchive = useConfirmTaskArchive();
  return useMemo(() => createInboxArchiveAction({
    runSessionAction, unarchiveSession, archiveBlockedByRunning, queueOfflineArchive, confirmArchive, t,
  }), [runSessionAction, unarchiveSession, archiveBlockedByRunning, queueOfflineArchive, confirmArchive, t]);
}
