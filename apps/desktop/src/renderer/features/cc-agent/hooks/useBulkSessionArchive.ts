import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { NavigateFunction } from 'react-router-dom';
import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { makerChatStore } from '@/lib/makerChatStore';
import { invalidateSessionScrollBookmark } from '@/lib/sessionScrollStore';
import { summarizeWorktreesForRemoval } from '@/lib/worktreeRemovalWarning';
import { archiveScheduleWarningMany } from '@/features/scheduler/lib/archiveScheduleWarning';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { readBindingActionState } from '../lib/sessionBindingAction';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { focusAnnotationPreviewBeforeSessionRemoval } from '../lib/sessionRemovalNavigation';
import {
  canQueueOfflineSessionArchive,
  queueOfflineArchiveForSession,
} from '../lib/offlineSessionArchive';

const log = createLogger('CCAgentSidebarUpper');
interface Options {
  bulkActionPending: 'archive' | 'delete' | null;
  selectedSessions: readonly Session[];
  runningSessionIds: ReadonlySet<string>;
  confirmDialog: (options: ConfirmOptions) => Promise<boolean>;
  patchLocal: (id: string, patch: Partial<Session>) => void;
  refreshSessions: () => Promise<unknown>;
  viewedSessionId: string | null | undefined;
  navigate: NavigateFunction;
  setBulkActionPending: Dispatch<SetStateAction<'archive' | 'delete' | null>>;
  setSelectedSessionIds: Dispatch<SetStateAction<Set<string>>>;
  setSelectionAnchorSessionId: Dispatch<SetStateAction<string | null>>;
}

export function useBulkSessionArchive({
  bulkActionPending, selectedSessions, runningSessionIds, confirmDialog,
  patchLocal, refreshSessions, viewedSessionId, navigate, setBulkActionPending,
  setSelectedSessionIds, setSelectionAnchorSessionId,
}: Options) {
  const { t } = useTranslation();
  return useCallback(async () => {
    if (bulkActionPending !== null) return;
    if (selectedSessions.some((session) =>
      isRemoteSessionWriteBlocked(session) && !canQueueOfflineSessionArchive(session))) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    const skippedNotActive = selectedSessions.filter(
      (session) => session.status !== 'active',
    ).length;
    const skippedRunning = selectedSessions.filter(
      (session) => session.status === 'active' && runningSessionIds.has(session.id),
    ).length;
    const preflightCandidates = selectedSessions.filter(
      (session) => session.status === 'active' && !runningSessionIds.has(session.id),
    );
    const bindings = await Promise.all(preflightCandidates.map(session => readBindingActionState(session.id, session)));
    const candidates = preflightCandidates.filter((_session, index) => bindings[index] === 'unbound');
    const skippedAttached = bindings.filter(state => state === 'attached').length;
    const skippedUnavailable = bindings.includes('unavailable');

    if (candidates.length === 0) {
      toast.warning(t(skippedUnavailable ? 'newChat.takeoverMask.bindingUnavailable' : 'ccAgent.sidebar.bulkSelection.archiveNone'));
      return;
    }

    const onlineCandidates = candidates.filter((session) => !canQueueOfflineSessionArchive(session));
    const scheduleWarning = await archiveScheduleWarningMany(t, onlineCandidates);
    const { dirtyCount, gitOperationCount, unverifiedCount } =
      await summarizeWorktreesForRemoval(onlineCandidates, 'archive');

    const skipNotes: string[] = [];
    if (skippedRunning > 0)
      skipNotes.push(t('ccAgent.sidebar.bulkSelection.skipRunning', { count: skippedRunning }));
    if (skippedAttached > 0)
      skipNotes.push(t('ccAgent.sidebar.bulkSelection.skipAttached', { count: skippedAttached }));
    if (skippedUnavailable) skipNotes.push(t('newChat.takeoverMask.bindingUnavailable'));
    if (skippedNotActive > 0)
      skipNotes.push(t('ccAgent.sidebar.bulkSelection.skipNotActive', { count: skippedNotActive }));
    const baseDescription =
      skipNotes.length > 0
        ? t('ccAgent.sidebar.bulkSelection.confirmArchive.descriptionWithSkip', {
            count: candidates.length,
            skip: skipNotes.join(t('ccAgent.sidebar.bulkSelection.skipSeparator')),
          })
        : t('ccAgent.sidebar.bulkSelection.confirmArchive.description', {
            count: candidates.length,
          });
    const description = [
      baseDescription,
      dirtyCount > 0
        ? t('ccAgent.sidebar.bulkSelection.confirmArchive.dirtyWorktreeWarning', {
            count: dirtyCount,
          })
        : '',
      gitOperationCount > 0
        ? t('ccAgent.sidebar.bulkSelection.confirmArchive.gitOperationWorktreeWarning', {
            count: gitOperationCount,
          })
        : '',
      unverifiedCount > 0
        ? t('ccAgent.sidebar.bulkSelection.confirmArchive.unverifiedWorktreeWarning', {
            count: unverifiedCount,
          })
        : '',
      scheduleWarning,
    ]
      .filter(Boolean)
      .join(' ');

    const ok = await confirmDialog({
      title: t('ccAgent.sidebar.bulkSelection.confirmArchive.title'),
      description,
      confirmText: t('ccAgent.sidebar.bulkSelection.confirmArchive.confirm'),
      cancelText: t('ccAgent.sidebar.bulkSelection.confirmArchive.cancel'),
    });
    if (!ok || focusAnnotationPreviewBeforeSessionRemoval(candidates.map((session) => session.id), viewedSessionId)) return;

    setBulkActionPending('archive');
    const failed: string[] = [];
    let queuedOffline = 0;
    try {
      for (const session of candidates) {
        if (canQueueOfflineSessionArchive(session)) {
          if (focusAnnotationPreviewBeforeSessionRemoval([session.id], viewedSessionId)) {
            failed.push(session.id);
            continue;
          }
          const queued = (await queueOfflineArchiveForSession(session)) === 'queued';
          if (queued) {
            queuedOffline += 1;
            makerChatStore.purgeSession(session.id);
          } else {
            failed.push(session.id);
          }
          continue;
        }
        try {
          const statusWriteTarget = await sessionService.resolveStatusWriteTarget(session.id);
          if (focusAnnotationPreviewBeforeSessionRemoval([session.id], viewedSessionId)) {
            failed.push(session.id);
            continue;
          }
          await sessionService.setStatus(session.id, 'archived', statusWriteTarget);
          makerChatStore.closeSessionQuery(session.id, undefined, { onlyIfIdle: true });
          if (statusWriteTarget.kind === 'local') {
            patchLocal(session.id, { status: 'archived', pinnedAt: null });
          }
          makerChatStore.purgeSession(session.id);
          invalidateSessionScrollBookmark(
            session.id,
            statusWriteTarget.kind === 'device-link' ? statusWriteTarget.deviceId : undefined,
          );
        } catch (err) {
          log.error('[bulk session archive]', err);
          failed.push(session.id);
        }
      }

      const failedIds = new Set(failed);
      const succeededIds = new Set(
        candidates.filter((session) => !failedIds.has(session.id)).map((session) => session.id),
      );
      try {
        await refreshSessions();
      } catch (err) {
        log.error('[bulk session archive] refresh sessions failed', err);
      }

      if (viewedSessionId && succeededIds.has(viewedSessionId)) {
        navigate('/cc-agent');
      }

      setSelectedSessionIds((prev) => {
        const next = new Set(prev);
        for (const id of succeededIds) next.delete(id);
        return next;
      });
      setSelectionAnchorSessionId((prev) => (prev && succeededIds.has(prev) ? null : prev));

      if (failed.length === 0) {
        const archived = t('ccAgent.sidebar.bulkSelection.archived', { count: succeededIds.size });
        toast.success(queuedOffline > 0
          ? `${archived} ${t('ccAgent.sidebar.offlineArchive.queuedMany', { count: queuedOffline })}`
          : archived);
      } else {
        toast.error(
          t('ccAgent.sidebar.bulkSelection.partialArchiveFailure', {
            ok: succeededIds.size,
            fail: failed.length,
          }),
        );
      }
    } finally {
      setBulkActionPending(null);
    }
  }, [
    viewedSessionId,
    bulkActionPending,
    confirmDialog,
    navigate,
    patchLocal,
    refreshSessions,
    runningSessionIds,
    selectedSessions,
    setBulkActionPending,
    setSelectedSessionIds,
    setSelectionAnchorSessionId,
    t,
  ]);

}
