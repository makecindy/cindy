import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmTaskArchive } from '../hooks/useConfirmTaskArchive';
import { loadActiveBoundSchedules } from '@/features/scheduler/lib/archiveScheduleWarning';
import { useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { archivesWithoutWorktreeNotice, resolveWorktreeRemovalPreflight } from '@/lib/worktreeRemovalWarning';

import { useSessionLifecycleActions } from '../hooks/useSessionLifecycleActions';
import { readBindingActionState } from './sessionBindingAction';
import { toggleSessionPin } from './toggleSessionPin';

const log = createLogger('sessionHardwareTaskActions');

export function useSessionHardwareTaskActions({
  session,
  remoteWritesBlocked,
  onRemoteWriteBlocked,
  patchLocal,
}: {
  session: Session | null;
  remoteWritesBlocked: boolean;
  onRemoteWriteBlocked: () => void;
  patchLocal?: (sessionId: string, patch: Partial<Session>) => void;
}): {
  togglePin: () => Promise<void>;
  archive: () => Promise<void>;
} {
  const { t } = useTranslation();
  const confirmTaskArchive = useConfirmTaskArchive();
  const { runSessionAction } = useSessionLifecycleActions();
  const { runningSessionIds } = useSessionRunningStatus(session?.id);
  const sessionId = session?.id ?? null;
  const pinnedAt = session?.pinnedAt ?? null;
  const deviceLinkDeviceId = session?.deviceLinkDeviceId;
  const orcaRole = session?.orcaRole;

  const togglePin = useCallback(async () => {
    if (!sessionId) return;
    if (remoteWritesBlocked) {
      onRemoteWriteBlocked();
      return;
    }
    await toggleSessionPin({
      sessionId,
      currentlyPinned: pinnedAt != null,
      oldPinnedAt: pinnedAt,
      oldSummary: session?.summary ?? null,
      deviceLinkDeviceId,
      patchLocal,
      onError: (err) => {
        log.error('[session pin]', err);
        toast.error(t('ccAgent.sidebar.pinFailed'));
      },
    });
  }, [deviceLinkDeviceId, onRemoteWriteBlocked, patchLocal, pinnedAt, remoteWritesBlocked, session?.summary, sessionId, t]);

  const archive = useCallback(async () => {
    if (!sessionId) return;
    if (remoteWritesBlocked) {
      onRemoteWriteBlocked();
      return;
    }
    if (runningSessionIds.has(sessionId)) {
      toast.warning(t('ccAgent.sidebar.archiveBlocked.running'));
      return;
    }
    await runSessionAction(sessionId, 'archive', {
      activeSessionId: sessionId,
      prepareArchive: async (isCurrent) => {
        const binding = await readBindingActionState(sessionId, session ?? undefined);
        if (binding !== 'unbound') {
          toast.warning(t(binding === 'attached'
            ? 'ccAgent.sidebar.archiveBlocked.attached'
            : 'newChat.takeoverMask.bindingUnavailable'));
          return false;
        }
        const boundSchedules =
          (await loadActiveBoundSchedules([
            { id: sessionId, deviceLinkDeviceId, orcaRole },
          ])).get(sessionId) ?? [];
        const preflight = await resolveWorktreeRemovalPreflight(sessionId, deviceLinkDeviceId);
        if (!isCurrent()) return false;
        return archivesWithoutWorktreeNotice(preflight) && boundSchedules.length === 0
          ? true
          : confirmTaskArchive(preflight, boundSchedules);
      },
    });
  }, [
    confirmTaskArchive,
    deviceLinkDeviceId,
    onRemoteWriteBlocked,
    orcaRole,
    remoteWritesBlocked,
    runSessionAction,
    runningSessionIds,
    session,
    sessionId,
    t,
  ]);

  return { togglePin, archive };
}
