import type { ReadTaskArchiveStatus } from '@cindy/maker-shared/ghost-card-task-archive';
import { useEffect, useRef } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useTranslation } from 'react-i18next';

import {
  cancelGhostCardTaskAutoArchive,
  enableGhostCardTaskAutoArchive,
  noteGhostCardTaskUserMessage,
  onGhostCardTaskArchiveRequest,
  checkGhostTaskAfterLeave,
} from '@/cindy-brain/ghostCardTaskArchive';
import { useTaskPrArchiveEligibility } from '@/contexts/PrRefsContext';
import { getDraftPresence } from '@/lib/composerDraftStore';
import { loadConfirmedActiveBoundScheduleNames } from '@/features/scheduler/lib/archiveScheduleWarning';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { isHookSchedulerOrigin } from '@/lib/messageAutomationOrigin';
import { toast } from '@/lib/toast';
import { isDirtyWorktree, resolveWorktreeRemovalPreflight } from '@/lib/worktreeRemovalWarning';

import { isSessionRemovalRouteCurrent } from '../lib/sessionRemovalNavigation';
import { useSessionLifecycleActions } from './useSessionLifecycleActions';

export function canAutoArchiveOnLeave(
  session: Session | null,
  view: { autoArchive: boolean; remoteWritesBlocked: boolean },
): boolean {
  return !!session && view.autoArchive && !view.remoteWritesBlocked &&
    !session.deviceLinkDeviceId && session.status === 'active' && session.pinnedAt == null;
}

export function useGhostCardTaskArchive({
  session,
  archive,
  remoteWritesBlocked,
  autoArchive,
}: {
  session: Session | null;
  archive: () => Promise<void>;
  remoteWritesBlocked: boolean;
  autoArchive: boolean;
}): void {
  const { t } = useTranslation();
  const { runSessionAction, unarchiveSession } = useSessionLifecycleActions();
  const sessionId = session?.id ?? null;
  const { checkEligibility } = useTaskPrArchiveEligibility(sessionId ?? '');

  useEffect(() => {
    if (!sessionId) return;
    return onGhostCardTaskArchiveRequest((id) => {
      if (id === sessionId && checkEligibility()) void archive();
    });
  }, [archive, sessionId, checkEligibility]);

  const latest = useRef(new Map<string, LeaveSnapshot>());
  if (session) {
    latest.current.delete(session.id);
    latest.current.set(session.id, { session, remoteWritesBlocked, runSessionAction, unarchiveSession, t });
    for (const key of latest.current.keys()) {
      if (latest.current.size <= LEAVE_SNAPSHOTS_KEPT) break;
      latest.current.delete(key);
    }
  }
  const canAutoArchive = canAutoArchiveOnLeave(session, { autoArchive, remoteWritesBlocked });
  useEffect(() => {
    if (!sessionId || !canAutoArchive) return;
    const owner = getDataOwnerGeneration();
    const disable = enableGhostCardTaskAutoArchive(sessionId);
    return () => {
      const continuedWithoutCard = disable();
      const snapshot = latest.current.get(sessionId);
      if (snapshot) checkGhostTaskAfterLeave(
        sessionId,
        {
          read: () => window.electronAPI.ghosts.taskArchiveStatus(sessionId),
          continuedWithoutCard,
          isOwnerCurrent: () => isDataOwnerGenerationCurrent(owner),
        },
        (current, readStatus) => autoArchiveLeftTask(snapshot, readStatus, current),
      );
    };
  }, [sessionId, canAutoArchive]);

  useEffect(() => {
    if (!sessionId || !canAutoArchive) return;
    const report = () => {
      const state = makerChatStore.getSnapshot(sessionId);
      if (state.historyLoaded) noteGhostCardTaskUserMessage(sessionId, lastUserAuthoredMessage(state.messages));
    };
    report();
    return makerChatStore.subscribe(sessionId, report);
  }, [sessionId, canAutoArchive]);
}

function lastUserAuthoredMessage(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role === 'user' && !m.sourcePlugin && (!m.automationOrigin || isHookSchedulerOrigin(m.automationOrigin))) return m.clientId;
  }
  return null;
}

interface LeaveSnapshot {
  session: Session;
  remoteWritesBlocked: boolean;
  runSessionAction: ReturnType<typeof useSessionLifecycleActions>['runSessionAction'];
  unarchiveSession: (sessionId: string) => Promise<void>;
  t: (key: string, options?: Record<string, unknown>) => string;
}

const LEAVE_SNAPSHOTS_KEPT = 4;

async function autoArchiveLeftTask(
  { session, remoteWritesBlocked, runSessionAction, unarchiveSession, t }: LeaveSnapshot,
  readStatus: ReadTaskArchiveStatus,
  visitCurrent: () => boolean,
): Promise<'waiting' | void> {
  const sessionId = session.id;
  if (!canAutoArchiveOnLeave(session, { autoArchive: true, remoteWritesBlocked })) return;
  if (!visitCurrent()) return;
  const status = await readStatus();
  if (!visitCurrent() || isSessionRemovalRouteCurrent(sessionId) || status === 'disabled') return;
  if (status === 'waiting') return 'waiting';
  if (makerChatStore.getRunningSnapshot().get(sessionId)?.isRunning) return 'waiting';
  let retryArchive = false;
  const archived = await runSessionAction(sessionId, 'archive', {
    activeSessionId: null,
    prepareArchive: async (isCurrent) => {
      const attached = await window.electronAPI.binding
        .resolveSession(sessionId)
        .then((binding) => binding.attached)
        .catch(() => true);
      if (attached) return false;
      const bound = await loadConfirmedActiveBoundScheduleNames([{ id: sessionId, orcaRole: session.orcaRole }]);
      if (!bound) return false;
      retryArchive = (bound.get(sessionId)?.length ?? 0) > 0;
      if (retryArchive) return false;
      const preflight = await resolveWorktreeRemovalPreflight(sessionId);
      const latest = await window.electronAPI.localDb.sessions.get(sessionId);
      if (latest?.status !== 'active' || latest.pinnedAt != null) return false;
      const confirmed = await readStatus();
      if (!visitCurrent() || !isCurrent() || isSessionRemovalRouteCurrent(sessionId)) return false;
      retryArchive = confirmed === 'waiting';
      if (confirmed !== 'ready') return false;
      if (isDirtyWorktree(preflight)) {
        toast.info(t('chat.ghostCall.taskAutoArchiveBlockedDirty', { title: session.title }), { duration: 8000 });
        return false;
      }
      return preflight === 'clean' && !getDraftPresence(sessionId);
    },
  });
  if (archived !== true) return retryArchive ? 'waiting' : undefined;
  toast.success(t('chat.ghostCall.taskAutoArchived', { title: session.title }), {
    duration: 8000,
    action: {
      label: t('chat.ghostCall.taskAutoArchivedUndo'),
      onClick: () => {
        cancelGhostCardTaskAutoArchive(sessionId);
        void unarchiveSession(sessionId);
      },
    },
  });
}
