import { readBindingActionState } from './lib/sessionBindingAction';
import { pickMoveProjectFolder, registerProjectFolderForMove, type MoveProjectFolderPick } from './lib/moveSessionToProjectFolder';
import { SessionProjectMenuButton } from './sidebar/SessionProjectMenuButton';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { SessionDeviceIndicator } from './SessionDeviceIndicator';
import { SessionTaskMenu, isUnlandedCreationPreview } from './sidebar/SessionTaskMenu';
import { PluginUiSlot } from '@/cindy-brain/PluginUiContributions';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Ellipsis, MessagesSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { createLogger } from '@/lib/logger';
import {
  archivesWithoutWorktreeNotice,
  deleteWorktreeWarningKey,
  prefetchDirtyWorktreeForRemoval,
  resolveWorktreeRemovalPreflight,
} from '@/lib/worktreeRemovalWarning';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useConfirmTaskArchive } from './hooks/useConfirmTaskArchive';
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { WINDOW_NO_DRAG_STYLE, useManualWindowDrag } from '@/components/layout/windowDrag';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import { useRegisterContentHeader } from '../feature-context';
import { useSessionLifecycleActions } from './hooks/useSessionLifecycleActions';
import { useMarkSessionsRead } from './hooks/useMarkSessionsRead';
import { markCompletedTaskHandled, shouldKeepCompletedTaskActive } from './lib/taskInboxCompletion';
import {
  getSessionDisplayTitle,
  isEmptyDraftSession,
  toStoredSessionTitle,
} from './lib/sessionDisplayTitle';
import {
  getVisibleSidebarSessionIds,
  pickSessionIdAfterRemoval,
} from './lib/sessionRemovalNavigation';
import { isOrcaLeadSession, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { GitContextBadge } from './GitContextBadge';
import { OrcaRemoteLeadBadge } from './OrcaRemoteLeadBadge';
import { PendingTaskMoveChip } from './PendingTaskMoveChip';
import { SessionOriginChip } from './SessionOriginChip';
import { BotTaskOwnerChip } from '@/features/bots/BotTaskOwnerChip';
import { SessionRenameInput } from './SessionRenameInput';
import { useSessionBoundSchedules } from '@/features/scheduler/lib/scheduleSessionBinding';
import { loadActiveBoundSchedules } from '@/features/scheduler/lib/archiveScheduleWarning';
import { ScheduleBindingBadge } from './sidebar/ScheduleBindingBadge';
import { isAutomationGeneratedSession } from './lib/scheduledSessionGrouping';
import { AutomationSessionButton } from './sidebar/AutomationSessionButton';
import { RemoteProjectIcon } from './sidebar/RemoteProjectIcon';
import { MENU_ITEM_CLASS } from './sidebar/menuStyles';
import { SessionProjectMoveSubmenu } from './sidebar/SessionProjectMoveSubmenu';
import { sessionMoveFailureFeedback } from '../../../shared/worktreeMoveGuardError';
import { NewProjectFromTaskDialog } from './sidebar/NewProjectFromTaskDialog';
import {
  askRunningTaskMove,
  isTaskTurnRunning,
  moveTaskAfterTurn,
  taskMoveMembers,
  taskMoveTargetName,
} from './sidebar/runningTaskMove';
import { moveTaskNow } from './sidebar/taskMoveDispatch';
import type { SessionMoveTarget } from './sidebar/sessionMoveTarget';
import { SessionShareExportDialog } from './sidebar/SessionShareExportDialog';
import { capturePreviewDeletion, remoteProjectsStore, useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import {
  removeOfflineInboxIntent,
  useOfflineInboxIntent,
} from '@/features/device-link/offlineInboxIntentsStore';
import { isRemoteSessionWriteBlocked } from './lib/remoteSessionWriteGuard';
import { canQueueOfflineSessionArchive } from './lib/offlineSessionArchive';
import { isOfflineArchiveIntent } from '@cindy/maker-shared/offline-inbox-intent';
import { Tip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import { TaskTagDots, TaskTagMenuSection, TaskTagEditor } from '@/features/task-tags/TaskTags';
import { isSharedTaskPeer } from '@cindy/device-link';
import { subscribeDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import {
  SessionSnoozeCustomDialog,
  SessionSnoozePickerDialog,
  useSessionSnooze,
} from './sidebar/SessionSnoozeAction';
import { setSessionNotificationsMuted } from './sidebar/sessionNotificationMute';
import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { useAllProjectInfo } from './hooks/useProjectInfo';
import { useSessionDisplayRunningState } from './hooks/useSessionDisplayRunningState';
import { useInboxWorkingTask } from './sidebar/useInboxWorkingTask';

const log = createLogger('SessionContentHeader');

export function SessionContentHeaderRegistration({
  session,
  remoteSessionUnavailable = false,
  remoteSyncing = false,
  readOnly = false,
}: {
  session: Session;
  remoteSessionUnavailable?: boolean;
  remoteSyncing?: boolean;
  readOnly?: boolean;
}) {
  useRegisterContentHeader(
    useMemo(
      () => (
        <SessionContentHeader
          session={session}
          remoteSessionUnavailable={remoteSessionUnavailable}
          remoteSyncing={remoteSyncing}
          readOnly={readOnly}
        />
      ),
      [readOnly, session, remoteSessionUnavailable, remoteSyncing],
    ),
  );
  return null;
}

interface SessionContentHeaderProps {
  session: Session;
  remoteSessionUnavailable?: boolean;
  remoteSyncing?: boolean;
  readOnly?: boolean;
}

export function SessionContentHeader({
  session: sessionProp,
  remoteSessionUnavailable = false,
  remoteSyncing = false,
  readOnly = false,
}: SessionContentHeaderProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { sessions, patchLocal } = useCCSessions();
  const remoteProjectSessions = useRemoteProjectSessions();
  const routeSessionById = useMemo(
    () => new Map([...sessions, ...remoteProjectSessions].map((s) => [s.id, s])),
    [sessions, remoteProjectSessions],
  );
  const session = routeSessionById.get(sessionProp.id) ?? sessionProp;
  const previewOnly = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (session.deviceLinkDeviceId ? isUnlandedCreationPreview(session) : false),
  );
  const sharedGuest = isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  const { runningSessionIds } = useSessionRunningStatus(session.id, { registerViewed: false });
  const { confirm: confirmDialog, confirmThree } = useConfirmDialog();
  const confirmTaskArchive = useConfirmTaskArchive();
  const { runSessionAction, unarchiveSession, queueOfflineArchive } = useSessionLifecycleActions();
  const { mode: taskListMode } = useTaskListMode();
  const markSessionsRead = useMarkSessionsRead();

  const isPinned = session.pinnedAt != null;
  const isArchived = session.status === 'archived';
  const isEmpty = isEmptyDraftSession(session);
  const remoteWritesBlocked =
    readOnly || sharedGuest || remoteSessionUnavailable || isRemoteSessionWriteBlocked(session);
  const remoteActionsBlocked = remoteWritesBlocked || previewOnly;
  const offlineInboxIntent = useOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
  const canOfflineInboxQueue =
    taskListMode === 'inbox' &&
    !readOnly &&
    !sharedGuest &&
    Boolean(session.deviceLinkDeviceId) &&
    !isSharedTaskPeer(session.deviceLinkDeviceId ?? '') &&
    isRemoteSessionWriteBlocked(session);
  const canQueueOfflineArchive = !readOnly && !sharedGuest && canQueueOfflineSessionArchive(session);
  const canUndoOfflineComplete =
    isArchived && canQueueOfflineArchive && isOfflineArchiveIntent(offlineInboxIntent);
  const canMoveToProject =
    !isEmpty && !session.remoteHostId && !session.deviceLinkDeviceId && !isArchived;
  const canExportShare =
    !isEmpty &&
    !session.remoteHostId &&
    session.orcaRole !== 'worker' &&
    !session.deviceLinkDeviceId;
  const projectOptions = useProjectPickerOptions();
  const boundSchedules = useSessionBoundSchedules(session.id, session.deviceLinkDeviceId);
  const headerSessions = useMemo(() => [session], [session]);
  const { displayRunningSessionIds } = useSessionDisplayRunningState(headerSessions, runningSessionIds);
  const isInboxWorking = useInboxWorkingTask(session, taskListMode === 'inbox', displayRunningSessionIds.has(session.id));
  const displayTitle =
    getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t)?.trim() ||
    t('ccAgent.sessionHeader.untitled');
  const titleKey = JSON.stringify([session.deviceLinkDeviceId ?? null, session.id]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const committedRef = useRef(false);
  const isEditing = editingKey === titleKey;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const [tagEditorOpen, setTagEditorOpen] = useState(false);
  const [snoozePickerOpen, setSnoozePickerOpen] = useState(false);
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const snoozeAction = useSessionSnooze(session);
  useEffect(() => {
    setEditingKey(null);
    setEditValue('');
    committedRef.current = true;
    setMenuOpen(false);
    setTagEditorOpen(false);
    setSnoozePickerOpen(false);
    setCustomSnoozeOpen(false);
  }, [session.id, session.deviceLinkDeviceId]);
  useEffect(() => {
    if (isInboxWorking) {
      setSnoozePickerOpen(false);
      setCustomSnoozeOpen(false);
    }
  }, [isInboxWorking]);
  const renderTagMenu = (shortcut: string | undefined) => (
    <TaskTagMenuSection
      session={session}
      shortcut={shortcut}
      onMore={() => {
        setMenuOpen(false);
        setTagEditorOpen(true);
      }}
    />
  );
  const showRemoteWriteBlockedToast = useCallback(() => {
    toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
  }, [t]);

  const startEdit = useCallback(() => {
    if (remoteActionsBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    setEditValue(displayTitle);
    committedRef.current = false;
    setEditingKey(titleKey);
  }, [displayTitle, remoteActionsBlocked, showRemoteWriteBlockedToast, titleKey]);

  const titleManualDrag = useManualWindowDrag();

  const commitTitle = useCallback(
    async (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmed = raw.trim();
      setEditingKey(null);
      const unchanged = !trimmed || trimmed === session.title || trimmed === displayTitle;
      if (remoteActionsBlocked) {
        if (!unchanged) showRemoteWriteBlockedToast();
        return;
      }
      if (unchanged) return;
      const stored = toStoredSessionTitle(session, trimmed);
      const oldTitle = session.title;
      patchLocal(session.id, { title: stored });
      try {
        await sessionService.patchMeta(session.id, { title: stored });
      } catch (err) {
        log.error('[session rename]', err);
        toast.error(t('ccAgent.sidebar.renameFailed'));
        patchLocal(session.id, { title: oldTitle });
      }
    },
    [
      displayTitle,
      remoteActionsBlocked,
      session.id,
      session.deviceLinkDeviceId,
      session.title,
      patchLocal,
      showRemoteWriteBlockedToast,
      t,
    ],
  );

  const handleTogglePin = useCallback(async () => {
    if (remoteActionsBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    const oldPinnedAt = session.pinnedAt;
    const newPinnedAt = isPinned ? null : new Date().toISOString();
    patchLocal(session.id, { pinnedAt: newPinnedAt });
    try {
      await sessionService.patchMeta(session.id, { pinnedAt: newPinnedAt });
    } catch (err) {
      log.error('[session pin]', err);
      toast.error(t('ccAgent.sidebar.pinFailed'));
      patchLocal(session.id, { pinnedAt: oldPinnedAt });
    }
  }, [
    isPinned,
    patchLocal,
    remoteActionsBlocked,
    session.id,
    session.pinnedAt,
    showRemoteWriteBlockedToast,
    t,
  ]);

  const handleCopyDeepLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(
        buildSessionDeepLink(session.id, { deviceId: session.deviceLinkDeviceId }),
      );
      toast.success(t('ccAgent.sidebar.deepLink.copied'));
    } catch (err) {
      log.warn('clipboard write failed', err);
      toast.warning(t('ccAgent.sidebar.deepLink.copyFailed'));
    }
  }, [session.deviceLinkDeviceId, session.id, t]);

  const canShowTaskMenu = !isEditing && !readOnly && (!sharedGuest || session.status === 'active');
  useAppShortcut('copy-session-link', () => {
    void handleCopyDeepLink();
    return true;
  }, { enabled: canShowTaskMenu });

  const handleOpenInNewWindow = useCallback(() => {
    if (remoteActionsBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    void window.electronAPI.maker.openSessionInNewWindow(session.id, session.deviceLinkDeviceId);
  }, [remoteActionsBlocked, session.deviceLinkDeviceId, session.id, showRemoteWriteBlockedToast]);

  const [newProjectTask, setNewProjectTask] = useState<Pick<Session, 'id' | 'orcaRole'> | null>(null);
  const closeNewProjectDialog = useCallback((open: boolean) => {
    if (!open) setNewProjectTask(null);
  }, []);

  const handleMoveSession = useCallback(
    async (target: SessionMoveTarget) => {
      if (session.remoteHostId || session.deviceLinkDeviceId) {
        toast.warning(t('ccAgent.sidebar.sessionMenu.moveToProjectRemoteUnsupported'));
        return;
      }
      const bindingState = await readBindingActionState(session.id, session);
      if (bindingState !== 'unbound') {
        toast.warning(t(bindingState === 'attached'
          ? 'ccAgent.sidebar.sessionMenu.moveToProjectAttachedBlocked'
          : 'newChat.takeoverMask.bindingUnavailable'));
        return;
      }

      if (target.kind === 'newProject') {
        setNewProjectTask({ id: session.id, orcaRole: session.orcaRole });
        return;
      }

      let targetWorkingDir = target.kind === 'project' ? target.workingDir : undefined;
      let moveProjectRegistration: MoveProjectFolderPick | null = null;
      if (target.kind === 'browseProject') {
        try {
          const picked = await pickMoveProjectFolder();
          if (!picked) return;
          targetWorkingDir = picked.workingDir;
          moveProjectRegistration = picked;
        } catch (err) {
          log.warn('[session move to project] directory picker failed', err);
          toast.error(t('ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
          return;
        }
      }

      if (target.kind !== 'dialogue' && !targetWorkingDir) return;
      const request = target.kind === 'dialogue'
        ? { workspaceKind: 'dialogue' as const }
        : { workspaceKind: 'project' as const, workingDir: targetWorkingDir };
      const registerPickedProject = async () => {
        if (!moveProjectRegistration) return true;
        try {
          return await registerProjectFolderForMove(moveProjectRegistration);
        } catch (err) {
          log.warn('[session move to project] project registration failed', err);
          const feedback = sessionMoveFailureFeedback(target.kind, err);
          if (feedback.level === 'warning') toast.warning(t(feedback.key));
          else toast.error(t(feedback.key));
          return false;
        }
      };
      const move = async () => {
        const moved = await sessionService.update(session.id, request);
        patchLocal(session.id, { workingDir: moved.workingDir, projectDir: moved.projectDir, workspaceKind: moved.workspaceKind });
        if (target.kind !== 'dialogue') {
          void recentWorkdirsStore.forceRefresh().catch(() => undefined);
        }
        toast.success(
          t(
            target.kind === 'dialogue'
              ? 'ccAgent.sidebar.sessionMenu.moveToDialogueDone'
              : 'ccAgent.sidebar.sessionMenu.moveToProjectDone',
          ),
        );
      };
      const reportFailure = (err: unknown) => {
        log.error('[session move]', err);
        const feedback = sessionMoveFailureFeedback(target.kind, err);
        if (feedback.level === 'warning') toast.warning(t(feedback.key));
        else toast.error(t(feedback.key));
      };

      const members = await taskMoveMembers(session);
      if (isTaskTurnRunning(members)) {
        const name = taskMoveTargetName(t, targetWorkingDir, projectOptions);
        const choice = await askRunningTaskMove(confirmThree, t, name);
        if (!choice) return;
        if (!(await registerPickedProject())) return;
        moveTaskAfterTurn({
          sessionId: session.id,
          memberIds: members,
          localTask: session,
          choice,
          name,
          move,
          onFailed: reportFailure,
        });
        return;
      }

      if (!(await registerPickedProject())) return;
      await moveTaskNow(session.id, null, move).catch(reportFailure);
    },
    [confirmThree, patchLocal, projectOptions, session, t],
  );

  const [shareExportOpen, setShareExportOpen] = useState(false);
  const handleArchive = useCallback(async (action: 'archive' | 'complete' = 'archive') => {
    if (previewOnly) {
      showRemoteWriteBlockedToast();
      return;
    }
    if (remoteWritesBlocked && action === 'archive' && canQueueOfflineArchive) {
      await queueOfflineArchive(session, session.id);
      return;
    }
    if (remoteWritesBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    if (runningSessionIds.has(session.id)) {
      toast.warning(t('ccAgent.sidebar.archiveBlocked.running'));
      return;
    }
    const bindingState = readBindingActionState(session.id, session);
    const blockedByAttachment = async () => {
      const state = await bindingState;
      if (state === 'unbound') return false;
      toast.warning(t(state === 'attached' ? 'ccAgent.sidebar.archiveBlocked.attached' : 'newChat.takeoverMask.bindingUnavailable'));
      return true;
    };
    if (action === 'complete' && await shouldKeepCompletedTaskActive(session.id, session)) {
      if (await blockedByAttachment()) return;
      const read = await markSessionsRead([session.id], session.deviceLinkDeviceId ?? undefined, { announce: false });
      if (read && await markCompletedTaskHandled(session.id, session)) {
        toast.info(t('shortcuts.toast.taskMarkedDone'));
      } else {
        toast.error(t('ccAgent.sidebar.inbox.completeFailed'));
      }
      return;
    }
    await runSessionAction(session.id, 'archive', {
      activeSessionId: session.id,
      prepareArchive: async (isCurrent) => {
        const boundSchedulesPromise = action === 'complete'
          ? Promise.resolve([])
          : loadActiveBoundSchedules([
              { id: session.id, deviceLinkDeviceId: session.deviceLinkDeviceId, orcaRole: session.orcaRole },
            ]).then((map) => map.get(session.id) ?? []);
        const [isAttached, boundSchedules] = await Promise.all([
          blockedByAttachment(),
          boundSchedulesPromise,
        ]);
        if (isAttached) return false;
        const preflight = await resolveWorktreeRemovalPreflight(session.id, session.deviceLinkDeviceId);
        if (!isCurrent()) return false;
        return archivesWithoutWorktreeNotice(preflight) && boundSchedules.length === 0
          ? true
          : confirmTaskArchive(preflight, boundSchedules, { session });
      },
    });
  }, [
    canQueueOfflineArchive,
    confirmTaskArchive,
    markSessionsRead,
    previewOnly,
    queueOfflineArchive,
    remoteWritesBlocked,
    runSessionAction,
    runningSessionIds,
    session,
    showRemoteWriteBlockedToast,
    t,
  ]);

  const handleUnarchive = useCallback(async () => {
    if (previewOnly) {
      showRemoteWriteBlockedToast();
      return;
    }
    if (canUndoOfflineComplete && session.deviceLinkDeviceId) {
      try {
        await removeOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
      } catch {
        toast.error(t('ccAgent.sidebar.unarchiveFailed'));
      }
      return;
    }
    if (remoteWritesBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    await unarchiveSession(session.id);
  }, [
    canUndoOfflineComplete,
    previewOnly,
    remoteWritesBlocked,
    session.deviceLinkDeviceId,
    session.id,
    showRemoteWriteBlockedToast,
    t,
    unarchiveSession,
  ]);

  const handleDelete = useCallback(async () => {
    const deletion = capturePreviewDeletion(session);
    if (deletion?.kind === 'blocked' || readOnly || sharedGuest || (remoteWritesBlocked && !deletion)) {
      showRemoteWriteBlockedToast();
      return;
    }
    const discardFailedPreview = deletion?.discard;
    const warningKey = discardFailedPreview ? null : deleteWorktreeWarningKey(
      await resolveWorktreeRemovalPreflight(session.id, session.deviceLinkDeviceId),
    );
    const ok = await confirmDialog({
      title: t('ccAgent.sidebar.confirmDelete.title'),
      description:
        t('ccAgent.sidebar.confirmDelete.description') +
        (isOrcaLeadSession(session) ? ' ' + t('ccAgent.sidebar.confirmDelete.collaborationHint') : '') +
        (warningKey ? ' ' + t(warningKey) : ''),
      confirmText: t('ccAgent.sidebar.confirmDelete.confirm'),
      cancelText: t('ccAgent.sidebar.confirmDelete.cancel'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    if (!discardFailedPreview && capturePreviewDeletion(session)) {
      showRemoteWriteBlockedToast();
      return;
    }
    const visibleSessionIds = getVisibleSidebarSessionIds();
    const hasVisibleListContext = visibleSessionIds.includes(session.id);
    const nextSessionId = pickSessionIdAfterRemoval(
      visibleSessionIds,
      new Set([session.id]),
      session.id,
    );
    const deleteRedirectRoute = nextSessionId
      ? await resolveSessionRoute(nextSessionId, routeSessionById.get(nextSessionId))
      : hasVisibleListContext
        ? '/cc-agent/new'
        : null;
    await runSessionAction(session.id, 'delete', {
      activeSessionId: session.id,
      discardFailedPreview,
      deleteRedirectRoute,
      deleteTarget: session.sideChatPromoted ? 'task' : session.source === 'side-chat' ? 'side-chat' : undefined,
    });
  }, [
    confirmDialog,
    remoteWritesBlocked,
    routeSessionById,
    runSessionAction,
    readOnly,
    session,
    sharedGuest,
    showRemoteWriteBlockedToast,
    t,
  ]);

  const { local: localProjectInfo, remote: remoteProjectInfo } = useAllProjectInfo();
  const projectNotificationsMuted = isSessionProjectNotificationsMuted(
    session,
    remoteProjectInfo,
    { localSnapshot: localProjectInfo },
  );

  const handleToggleMute = useCallback(() => {
    if (remoteWritesBlocked || isArchived || isEmpty || session.deviceLinkDeviceId) {
      if (remoteWritesBlocked) showRemoteWriteBlockedToast();
      return;
    }
    if (projectNotificationsMuted) {
      toast.info(t('projectSettings.alreadyMutedByProject'));
      return;
    }
    const nextMuted = session.notificationsMuted !== true;
    void setSessionNotificationsMuted(session, nextMuted)
      .then(() => {
        toast.info(
          t(
            nextMuted
              ? 'shortcuts.toast.notificationsMuted'
              : 'shortcuts.toast.notificationsUnmuted',
          ),
        );
      })
      .catch(() => toast.error(t('ccAgent.sidebar.muteNotificationsFailed')));
  }, [isArchived, isEmpty, projectNotificationsMuted, remoteWritesBlocked, session, showRemoteWriteBlockedToast, t]);

  useEffect(() => {
    if (!canShowTaskMenu) return;
    const unsubNormal = subscribeDesktopShortcutCommand((command) => {
      switch (command.type) {
        case 'rename-task':
          if (sharedGuest) return false;
          startEdit();
          return true;
        case 'edit-task-tags':
          if (sharedGuest) return false;
          if (previewOnly || remoteWritesBlocked) {
            showRemoteWriteBlockedToast();
          } else {
            setTagEditorOpen(true);
          }
          return true;
        case 'snooze-task':
          if (sharedGuest || isArchived || isInboxWorking) return false;
          if (previewOnly || (remoteWritesBlocked && !canOfflineInboxQueue)) {
            showRemoteWriteBlockedToast();
          } else {
            setSnoozePickerOpen(true);
          }
          return true;
        case 'delete-task':
          if (sharedGuest) return false;
          void handleDelete();
          return true;
        case 'open-task-new-window':
          if (sharedGuest || isEmpty) return false;
          handleOpenInNewWindow();
          return true;
        case 'toggle-task-mute':
          if (sharedGuest || isArchived || isEmpty || session.deviceLinkDeviceId) return false;
          handleToggleMute();
          return true;
        case 'copy-session-link':
          void handleCopyDeepLink();
          return true;
        default:
          return false;
      }
    });
    const unsubFallback = subscribeDesktopShortcutCommand(
      (command) => {
        if (command.type !== 'archive-or-complete-task') return false;
        if (sharedGuest || isArchived || isEmpty || isInboxWorking) return false;
        void handleArchive(taskListMode === 'inbox' ? 'complete' : 'archive');
        return true;
      },
      { priority: 'fallback' },
    );
    return () => {
      unsubNormal();
      unsubFallback();
    };
  }, [
    canOfflineInboxQueue,
    canShowTaskMenu,
    handleArchive,
    handleCopyDeepLink,
    handleDelete,
    handleOpenInNewWindow,
    handleToggleMute,
    isArchived,
    isEmpty,
    isInboxWorking,
    previewOnly,
    remoteWritesBlocked,
    session.deviceLinkDeviceId,
    sharedGuest,
    showRemoteWriteBlockedToast,
    startEdit,
    taskListMode,
  ]);

  return (
    <div className="flex min-w-0 items-center gap-0.5 pl-1">
      <PluginUiSlot position="session.header" sessionId={session.id} disabled={!!session.remoteHostId || !!session.deviceLinkDeviceId} />
      {!session.sideChatPromoted && session.source === 'side-chat' && session.parentSessionId && (
        <Tip text={t('chat.sideChat.returnMain')}>
          <Button variant="secondary" tone="quiet" size="sm" className="w-7 p-0" style={WINDOW_NO_DRAG_STYLE}
            aria-label={t('chat.sideChat.returnMain')}
            onClick={() => void resolveSessionRoute(session.parentSessionId!).then(route => navigate(route))
              .catch(() => toast.error(t('chat.sideChat.failed')))}>
            <ArrowLeft size={16} />
          </Button>
        </Tip>
      )}
      {boundSchedules.length > 0 ? (
        <span className="mr-1 inline-flex" style={WINDOW_NO_DRAG_STYLE}>
          <ScheduleBindingBadge
            schedules={boundSchedules}
            deviceLinkDeviceId={session.deviceLinkDeviceId}
            size={13}
            className="size-4"
          />
        </span>
      ) : isAutomationGeneratedSession(session) ? (
        <span className="mr-1 inline-flex size-4 items-center justify-center" style={WINDOW_NO_DRAG_STYLE}>
          <AutomationSessionButton
            sessionId={session.id}
            deviceLinkDeviceId={session.deviceLinkDeviceId}
            size={13}
            activeForeground={false}
            centered
          />
        </span>
      ) : null}
      {!isEditing && (session.deviceLinkDeviceId ? (
        <SessionDeviceIndicator
          key={session.deviceLinkDeviceId}
          deviceId={session.deviceLinkDeviceId}
          fallbackName={session.deviceLinkDeviceName ?? remoteProjectsStore.getDeviceName(session.deviceLinkDeviceId)}
          connectionStatus={session.deviceLinkConnectionStatus}
        />
      ) : session.remoteHostId ? (
        <Tip text={session.remoteHostId} side="bottom">
          <span className="mr-1 inline-flex shrink-0" style={WINDOW_NO_DRAG_STYLE}>
            <RemoteProjectIcon kind="ssh" className="text-[var(--cmd-palette-item-meta)]" />
          </span>
        </Tip>
      ) : null)}

      {session.workspaceKind === 'dialogue' ? (
        <span className="mr-1 inline-flex size-5 shrink-0 items-center justify-center text-[var(--text-secondary)]" aria-hidden="true">
          <MessagesSquare size={16} strokeWidth={1.75} />
        </span>
      ) : !sharedGuest && sessionProjectDirectory(session) ? (
        <SessionProjectMenuButton
          key={`${session.deviceLinkDeviceId ?? ''}:${session.remoteHostId ?? ''}:${sessionProjectDirectory(session)}`}
          session={session} disabled={remoteWritesBlocked}
        />
      ) : null}
      {isEditing ? (
        <div style={WINDOW_NO_DRAG_STYLE}>
          <SessionRenameInput
            sessionId={session.id}
            value={editValue}
            onValueChange={setEditValue}
            onCommit={(raw) => void commitTitle(raw)}
            onCancel={() => {
              committedRef.current = true;
              setEditingKey(null);
            }}
            containerClassName="w-72 max-w-[40vw]"
            inputClassName="h-7 text-sm font-medium text-foreground"
          />
        </div>
      ) : (
        <span
          {...titleManualDrag}
          onDoubleClick={sharedGuest ? undefined : startEdit}
          title={displayTitle}
          className="min-w-0 max-w-[40vw] cursor-default truncate text-sm font-medium text-foreground"
          style={WINDOW_NO_DRAG_STYLE}
        >
          {displayTitle}
        </span>
      )}

      {remoteSyncing && (
        <Tip text={t('ccAgent.remoteSession.syncing')}>
          <span
            role="status"
            aria-label={t('ccAgent.remoteSession.syncing')}
            aria-busy="true"
            className="mx-1 inline-flex shrink-0 text-[var(--text-tertiary)]"
            style={WINDOW_NO_DRAG_STYLE}
          >
            <Spinner size={14} />
          </span>
        </Tip>
      )}

      {!isEditing && !!session.tags?.length && (
        <span
          className="mx-1 shrink-0 [--task-tag-ring-bg:hsl(var(--content-area))]"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <TaskTagDots tags={session.tags} />
        </span>
      )}

      {!isEditing && <OrcaRemoteLeadBadge session={session} />}

      {!isEditing && <BotTaskOwnerChip session={session} />}

      {!isEditing && <SessionOriginChip session={session} />}

      {canShowTaskMenu && (
        <DropdownMenu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (open && !sharedGuest)
              prefetchDirtyWorktreeForRemoval(session.id, session.deviceLinkDeviceId);
          }}
        >
          <DropdownMenuTrigger asChild>
            <Tip text={t('ccAgent.sessionHeader.moreActions')} side="bottom">
              <button
                ref={menuTriggerRef}
                className={cn(
                  'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg',
                  'text-[var(--cmd-palette-item-meta)] transition-colors',
                  'hover:bg-titlebar-button-hover hover:text-foreground',
                  'focus-visible:outline-none data-[state=open]:bg-titlebar-button-hover',
                )}
                aria-label={t('ccAgent.sessionHeader.moreActions')}
                style={WINDOW_NO_DRAG_STYLE}
              >
                <Ellipsis size={15} />
              </button>
            </Tip>
          </DropdownMenuTrigger>
          <SessionTaskMenu
            key={`${session.deviceLinkDeviceId ?? ''}:${session.id}`}
            session={session}
            open={menuOpen}
            writeBlocked={remoteWritesBlocked}
            snoozeAction={!isArchived && !sharedGuest && !isInboxWorking ? snoozeAction : undefined}
            allowSnoozeWhenWriteBlocked={canOfflineInboxQueue && !isInboxWorking}
            allowUnarchiveWhenWriteBlocked={canUndoOfflineComplete}
            allowArchiveWhenWriteBlocked={canQueueOfflineArchive}
            allowDeleteWhenWriteBlocked={!readOnly && !sharedGuest && menuOpen && capturePreviewDeletion(session)?.kind === 'discard'}
            returnFocus={() => menuTriggerRef.current?.focus()}
            onRename={startEdit}
            onPin={() => void handleTogglePin()}
            onArchive={() => void handleArchive()}
            onUnarchive={() => void handleUnarchive()}
            onDelete={() => void handleDelete()}
            onOpenInNewWindow={handleOpenInNewWindow}
            showActiveTaskShortcuts
            archiveShortcutEnabled={taskListMode === 'tasks'}
            tags={renderTagMenu}
            copy={(copyShortcut) => (
              <DropdownMenuItem
                onSelect={() => void handleCopyDeepLink()}
                className={MENU_ITEM_CLASS}
              >
                {t('ccAgent.sidebar.sessionMenu.copySessionLink')}
                {copyShortcut && <DropdownMenuShortcut aria-hidden>{copyShortcut}</DropdownMenuShortcut>}
              </DropdownMenuItem>
            )}
            exportShare={
              canExportShare && (
                <DropdownMenuItem
                  onSelect={() => setShareExportOpen(true)}
                  className={MENU_ITEM_CLASS}
                >
                  {t('ccAgent.sidebar.sessionMenu.exportShare')}
                </DropdownMenuItem>
              )
            }
            move={
              canMoveToProject && (
                <SessionProjectMoveSubmenu
                  projectOptions={projectOptions}
                  currentSession={session}
                  isDialogue={session.workspaceKind === 'dialogue'}
                  onSelectProject={(workingDir) =>
                    void handleMoveSession({ kind: 'project', workingDir })
                  }
                  onBrowseProject={() => void handleMoveSession({ kind: 'browseProject' })}
                  onNewProject={() => void handleMoveSession({ kind: 'newProject' })}
                  onMoveToDialogue={() => void handleMoveSession({ kind: 'dialogue' })}
                />
              )
            }
          />
        </DropdownMenu>
      )}

      <GitContextBadge session={session} />

      {!isEditing && <PendingTaskMoveChip session={session} />}

      {tagEditorOpen && !previewOnly && <TaskTagEditor session={session} onClose={() => setTagEditorOpen(false)} />}

      {snoozePickerOpen && !isArchived && !sharedGuest && (
        <SessionSnoozePickerDialog
          session={session}
          action={snoozeAction}
          onCustom={() => setCustomSnoozeOpen(true)}
          onDismiss={() => setSnoozePickerOpen(false)}
        />
      )}

      {customSnoozeOpen && !isArchived && !sharedGuest && (
        <SessionSnoozeCustomDialog
          session={session}
          action={snoozeAction}
          onDismiss={() => setCustomSnoozeOpen(false)}
        />
      )}

      {newProjectTask && (
        <NewProjectFromTaskDialog
          task={newProjectTask}
          onOpenChange={closeNewProjectDialog}
          onCreated={(result) => {
            patchLocal(newProjectTask.id, { ...result.session, workspaceKind: 'project' });
            void recentWorkdirsStore.forceRefresh().catch(() => undefined);
            toast.success(t('ccAgent.sidebar.newProjectDialog.done'));
          }}
        />
      )}

      {shareExportOpen && (
        <SessionShareExportDialog
          open={shareExportOpen}
          sessionId={session.id}
          onOpenChange={setShareExportOpen}
        />
      )}
    </div>
  );
}
