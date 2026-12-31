import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { NavigateFunction } from 'react-router-dom';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { makerChatStore } from '@/lib/makerChatStore';
import { invalidateSessionScrollBookmark } from '@/lib/sessionScrollStore';
import { summarizeWorktreesForRemoval } from '@/lib/worktreeRemovalWarning';
import { archiveScheduleWarningMany } from '@/features/scheduler/lib/archiveScheduleWarning';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { getOfflineInboxIntent } from '@/features/device-link/offlineInboxIntentsStore';
import {
  buildLocalRestoreIdentity,
  showBulkArchiveUndoToast,
  type BulkArchiveUndoEntry,
} from '../lib/bulkArchiveUndo';
import { beginBulkSessionAction, type BulkSessionConfirm } from '../lib/bulkSessionAction';
import { readBindingActionState } from '../lib/sessionBindingAction';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import {
  canQueueOfflineSessionArchive,
  queueOfflineArchiveForSession,
} from '../lib/offlineSessionArchive';

const log = createLogger('CCAgentSidebarUpper');
interface Options {
  bulkActionPending: 'archive' | 'delete' | null;
  selectedSessions: readonly Session[];
  runningSessionIds: ReadonlySet<string>;
  confirmDialog: BulkSessionConfirm;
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
    const action = beginBulkSessionAction(confirmDialog);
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
    if (!action.isCurrent()) return;
    const candidates = preflightCandidates.filter((_session, index) => bindings[index] === 'unbound');
    const skippedAttached = bindings.filter(state => state === 'attached').length;
    const skippedUnavailable = bindings.includes('unavailable');

    if (candidates.length === 0) {
      toast.warning(t(skippedUnavailable ? 'newChat.takeoverMask.bindingUnavailable' : 'ccAgent.sidebar.bulkSelection.archiveNone'));
      return;
    }

    const onlineCandidates = candidates.filter((session) => !canQueueOfflineSessionArchive(session));
    const scheduleWarning = await archiveScheduleWarningMany(t, onlineCandidates);
    if (!action.isCurrent()) return;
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

    const ok = await action.confirm({
      title: t('ccAgent.sidebar.bulkSelection.confirmArchive.title'),
      description,
      confirmText: t('ccAgent.sidebar.bulkSelection.confirmArchive.confirm'),
      cancelText: t('ccAgent.sidebar.bulkSelection.confirmArchive.cancel'),
    });
    if (!ok || !action.isCurrent()) return;

    setBulkActionPending('archive');
    const failed: string[] = [];
    const undoEntries: BulkArchiveUndoEntry[] = [];
    let queuedOffline = 0;
    try {
      for (const session of candidates) {
        if (!action.isCurrent()) return;
        if (canQueueOfflineSessionArchive(session)) {
          const queued = (await queueOfflineArchiveForSession(session)) === 'queued';
          if (!action.isCurrent()) return;
          if (queued) {
            queuedOffline += 1;
            const queuedIntent = session.deviceLinkDeviceId
              ? getOfflineInboxIntent(session.deviceLinkDeviceId, session.id)
              : undefined;
            if (session.deviceLinkDeviceId) {
              undoEntries.push({
                kind: 'offline-remote',
                sessionId: session.id,
                deviceId: session.deviceLinkDeviceId,
                intentCreatedAt: queuedIntent?.kind === 'archive' ? queuedIntent.createdAt : null,
                pinnedAt: session.pinnedAt ?? null,
              });
            }
            makerChatStore.purgeSession(session.id);
          } else {
            failed.push(session.id);
          }
          continue;
        }
        try {
          const statusWriteTarget = await sessionService.resolveStatusWriteTarget(session.id);
          if (!action.isCurrent()) return;
          const archived = await sessionService.setStatus(session.id, 'archived', statusWriteTarget);
          if (!action.isCurrent()) return;
          makerChatStore.closeSessionQuery(session.id, undefined, { onlyIfIdle: true });
          if (statusWriteTarget.kind === 'local') {
            patchLocal(session.id, { status: 'archived', pinnedAt: null });
            undoEntries.push({
              kind: 'local-session',
              sessionId: session.id,
              expected: buildLocalRestoreIdentity(archived) ?? buildLocalRestoreIdentity(session),
              archivedAt: archived?.archivedAt ?? null,
              pinnedAt: session.pinnedAt ?? null,
            });
          } else {
            undoEntries.push({
              kind: 'remote-session',
              sessionId: session.id,
              deviceId: statusWriteTarget.deviceId,
              archivedAt: archived?.archivedAt ?? null,
              pinnedAt: session.pinnedAt ?? null,
            });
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

      if (!action.isCurrent()) return;
      const failedIds = new Set(failed);
      const succeededIds = new Set(
        candidates.filter((session) => !failedIds.has(session.id)).map((session) => session.id),
      );
      try {
        await refreshSessions();
      } catch (err) {
        log.error('[bulk session archive] refresh sessions failed', err);
      }

      if (!action.isCurrent()) return;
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
        showBulkArchiveUndoToast({
          variant: 'success',
          message: queuedOffline > 0
            ? `${archived} ${t('ccAgent.sidebar.offlineArchive.queuedMany', { count: queuedOffline })}`
            : archived,
          entries: undoEntries,
          isOwnerCurrent: action.isCurrent,
          patchLocal,
          refreshSessions,
          t,
        });
      } else {
        showBulkArchiveUndoToast({
          variant: 'error',
          message: t('ccAgent.sidebar.bulkSelection.partialArchiveFailure', {
            ok: succeededIds.size,
            fail: failed.length,
          }),
          entries: undoEntries,
          isOwnerCurrent: action.isCurrent,
          patchLocal,
          refreshSessions,
          t,
        });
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
