import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmTaskArchive } from '../hooks/useConfirmTaskArchive';
import { loadActiveBoundSchedules } from '@/features/scheduler/lib/archiveScheduleWarning';
import { useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { archivesWithoutWorktreeNotice, resolveWorktreeRemovalPreflight } from '@/lib/worktreeRemovalWarning';

import { useSessionLifecycleActions } from '../hooks/useSessionLifecycleActions';
import { readBindingActionState } from './sessionBindingAction';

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
  const { runningSessionIds } = useSessionRunningStatus(session?.id, { registerViewed: false });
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
    const newPinnedAt = pinnedAt ? null : new Date().toISOString();
    const oldSummary = session?.summary ?? null;
    patchLocal?.(
      sessionId,
      pinnedAt ? { pinnedAt: null, summary: null } : { pinnedAt: newPinnedAt },
    );
    try {
      await sessionService.patchMeta(sessionId, { pinnedAt: newPinnedAt });
    } catch (err) {
      log.error('[session pin]', err);
      toast.error(t('ccAgent.sidebar.pinFailed'));
      patchLocal?.(sessionId, pinnedAt ? { pinnedAt, summary: oldSummary } : { pinnedAt });
    }
  }, [onRemoteWriteBlocked, patchLocal, pinnedAt, remoteWritesBlocked, session, sessionId, t]);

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
          : confirmTaskArchive(preflight, boundSchedules, { session });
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
