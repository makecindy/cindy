import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  GitPullRequest,
  Home,
  RotateCcw,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import {
  MAX_STATUS_QUERIES,
  prKindLabel,
  prNumberLabel,
  prStatusKey,
  sessionPrUrl,
} from '@cindy/maker-shared';

import { PluginUiSlot } from '@/cindy-brain/PluginUiContributions';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { usePrActions, usePrRefsForSession, usePrStatuses } from '@/contexts/PrRefsContext';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { formatBotListTimestamp } from '@/features/bots/botListDisplay';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import { BotTaskStatusIcon, type BotTaskVisualStatus } from '@/features/bots/BotTaskStatusIcon';
import { TeammateSessionMenu } from '@/features/bots/TeammateSessionMenu';
import {
  botTaskHarnessLabel,
  botTaskLiveDetail,
  type BotWorkspaceTaskItem,
} from '@/features/bots/useBotWorkspaceData';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { PR_STATUS_ICON, prStatusColor } from '@/features/cc-agent/gitContextPrVisuals';
import { usePartnerInboxTaskAction } from '@/features/cc-agent/hooks/usePartnerInboxTaskAction';
import { useSessionLifecycleActions } from '@/features/cc-agent/hooks/useSessionLifecycleActions';
import {
  useWorkerProjection,
  useWorkerProjectionOwner,
} from '@/features/cc-agent/hooks/workerProjectionStore';
import { SessionRenameInput } from '@/features/cc-agent/SessionRenameInput';
import { canQueueOfflineSessionArchive, hasQueuedOfflineArchive } from '@/features/cc-agent/lib/offlineSessionArchive';
import { readBindingActionState } from '@/features/cc-agent/lib/sessionBindingAction';
import { isEmptyDraftSession } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { SessionSnoozeAction, useSessionSnooze } from '@/features/cc-agent/sidebar/SessionSnoozeAction';
import { removeOfflineInboxIntent } from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useWindowVisible } from '@/hooks/useWindowVisible';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaLeadSession, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  clearSessionAttention,
  clearSystemSessionAttention,
  registerActiveViewedSession,
  useSessionAttentionKind,
} from '@/lib/sessionAttentionStore';
import * as sessionService from '@/lib/sessionService';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { prefetchDirtyWorktreeForRemoval } from '@/lib/worktreeRemovalWarning';
import type { BotDelegationView } from '../../../../../shared/botDelegation';
import { isActiveWorkerStatus } from '../../../../../shared/orca-worker-status';
import { shouldShowOpenPathError } from '../../../../../shared/openPathResult';
import { registerEmbeddedSidebarHost } from '../../lib/embeddedSidebarHost';
import { BotTaskModelMetadata } from './BotTaskModelMetadata';
import { canToggleTaskArchive, useBotInboxArchive } from './useBotInboxArchive';

function BotTaskDetailSnoozeButton({
  session,
  onSnoozed,
}: {
  session: Session;
  onSnoozed: () => void;
}) {
  const snoozeAction = useSessionSnooze(session, {
    onSuccess: (until) => {
      if (until !== null) onSnoozed();
    },
  });
  const handleOpenChange = useCallback(() => undefined, []);
  return (
    <SessionSnoozeAction
      session={session}
      action={snoozeAction}
      isActive={false}
      onOpenChange={handleOpenChange}
      variant="button"
      buttonTestId="bot-glance-task-snooze"
      buttonClassName="w-7 px-0 [@container(min-width:440px)]:w-auto [@container(min-width:440px)]:px-2"
      labelClassName="hidden [@container(min-width:440px)]:inline"
    />
  );
}

export interface BotTaskDetailPaneProps {
  rootSessionId: string;
  bot: BotChatIdentity;
  selectedTaskId: string;
  selectedTaskDeviceId: string | null;
  taskItem: BotWorkspaceTaskItem | null;
  delegation?: BotDelegationView | null;
  allTasks: readonly BotWorkspaceTaskItem[];
  viewVisible: boolean;
  onBack: () => void;
  onSelectTask: (taskId: string, deviceId: string | null) => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(target.closest('[role="dialog"], [role="menu"], [role="listbox"]'));
}

function workdirBasename(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

export function BotTaskDetailPane({
  rootSessionId,
  bot,
  selectedTaskId,
  selectedTaskDeviceId,
  taskItem,
  delegation = null,
  allTasks,
  viewVisible,
  onBack,
  onSelectTask,
}: BotTaskDetailPaneProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const localDeviceId = useOptionalAuthDeviceId();
  const [pinnedTaskKey, setPinnedTaskKey] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [completingTaskKeys, setCompletingTaskKeys] = useState<ReadonlySet<string>>(() => new Set());
  const completingKeysRef = useRef<Set<string>>(new Set());
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editTitleValue, setEditTitleValue] = useState('');
  const committedTitleRef = useRef(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const effectiveDeviceId =
    taskItem?.session.deviceLinkDeviceId ?? selectedTaskDeviceId ?? null;
  const isRemoteHost = Boolean(
    effectiveDeviceId && (!localDeviceId || effectiveDeviceId !== localDeviceId),
  );
  const viewedDeviceId = isRemoteHost ? effectiveDeviceId : undefined;
  const windowVisible = useWindowVisible(viewVisible);
  const readAttempt = useRef<{ id: string; attempted: boolean } | null>(null);
  const selectedAttentionKind = useSessionAttentionKind(selectedTaskId, viewedDeviceId);
  const status: BotTaskVisualStatus = taskItem ? taskItem.status : 'pending';
  const { confirm } = useConfirmDialog();
  const { patchLocal } = useCCSessions({ includeArchived: 'all' });
  const { runSessionAction, unarchiveSession, queueOfflineArchive } = useSessionLifecycleActions({
    includeArchived: 'all',
  });
  const handlePartnerTaskAction = usePartnerInboxTaskAction();
  const toggleInboxArchive = useBotInboxArchive();

  const taskOriginKey = selectedTaskId ? `${effectiveDeviceId ?? ''}:${selectedTaskId}` : '';
  const activeTaskKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeTaskKey.current = taskOriginKey;
    return () => { activeTaskKey.current = null; };
  }, [taskOriginKey]);
  const returnIfCurrentTask = useCallback(() => {
    if (activeTaskKey.current === taskOriginKey) onBack();
  }, [onBack, taskOriginKey]);
  const originReady = Boolean(selectedTaskId) && (!isRemoteHost || pinnedTaskKey === taskOriginKey);
  const remoteWritesBlocked = Boolean(
    taskItem?.session.deviceLinkDeviceId &&
      taskItem.session.deviceLinkConnectionStatus &&
      taskItem.session.deviceLinkConnectionStatus !== 'connected',
  );

  useEffect(() => {
    if (!selectedTaskId || !rootSessionId || taskItem?.session.remoteHostId) return;
    return registerEmbeddedSidebarHost(selectedTaskId, rootSessionId, isRemoteHost ? effectiveDeviceId : null);
  }, [effectiveDeviceId, isRemoteHost, rootSessionId, selectedTaskId, taskItem?.session.remoteHostId]);

  useEffect(() => {
    setIsEditingTitle(false);
    setMenuOpen(false);
  }, [selectedTaskId]);

  useEffect(() => {
    if (!selectedTaskId) return;
    if (isRemoteHost && effectiveDeviceId) {
      const existing = remoteProjectsStore.getSessionDeviceId(selectedTaskId);
      if (!existing || existing === effectiveDeviceId) {
        remoteProjectsStore.pinSessionOrigin(effectiveDeviceId, selectedTaskId);
      }
      setPinnedTaskKey(taskOriginKey);
    }
  }, [effectiveDeviceId, isRemoteHost, selectedTaskId, taskOriginKey]);

  useEffect(() => {
    if (!viewVisible || !selectedTaskId) return;
    return registerActiveViewedSession(selectedTaskId, viewedDeviceId);
  }, [selectedTaskId, viewVisible, viewedDeviceId]);

  useEffect(() => {
    if (!viewVisible || !selectedTaskId || (!isRemoteHost && !windowVisible)) {
      readAttempt.current = null;
      return;
    }
    if (status === 'awaiting' || status === 'error' || status === 'running') return;
    if (!isRemoteHost && readAttempt.current?.id !== selectedTaskId) readAttempt.current = { id: selectedTaskId, attempted: false };
    if (selectedAttentionKind !== 'done' && taskItem?.attention !== 'done') {
      if (!isRemoteHost && selectedAttentionKind === undefined && !readAttempt.current?.attempted && window.electronAPI?.platform === 'win32') {
        clearSystemSessionAttention(selectedTaskId, 'passive', undefined, { dismissReadCompletions: true });
        if (readAttempt.current) readAttempt.current.attempted = true;
      }
      return;
    }
    const clearOptions = isRemoteHost
      ? { intent: 'passive' as const, deviceId: viewedDeviceId }
      : { intent: 'passive' as const, dismissReadCompletions: true };
    if (clearSessionAttention(selectedTaskId, clearOptions)) {
      if (!isRemoteHost && readAttempt.current) readAttempt.current.attempted = true;
    } else if (isRemoteHost) {
      clearSystemSessionAttention(selectedTaskId, 'passive', viewedDeviceId);
    }
  }, [
    isRemoteHost,
    selectedAttentionKind,
    selectedTaskId,
    status,
    taskItem?.attention,
    viewVisible,
    viewedDeviceId,
    windowVisible,
  ]);

  useEffect(() => {
    if (!viewVisible || status === 'awaiting') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (isEditableElement(event.target)) return;
      const target = event.target;
      if (
        target instanceof Node &&
        target !== document.body &&
        target !== document.documentElement &&
        paneRef.current &&
        !paneRef.current.contains(target)
      ) {
        return;
      }
      event.preventDefault();
      onBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onBack, status, viewVisible]);

  const { registerPrConsumer } = usePrActions();
  useEffect(() => {
    if (!viewVisible || !selectedTaskId) return;
    return registerPrConsumer(selectedTaskId, effectiveDeviceId ?? undefined);
  }, [effectiveDeviceId, registerPrConsumer, selectedTaskId, viewVisible]);

  const pullRequests = usePrRefsForSession(selectedTaskId).slice(0, MAX_STATUS_QUERIES);
  const { statuses, successfulStatuses } = usePrStatuses(selectedTaskId);

  const isOrcaLead = taskItem?.session.orcaRole === 'lead';
  const workerLeadId = isOrcaLead && viewVisible ? selectedTaskId : undefined;
  useWorkerProjectionOwner(workerLeadId);
  const workerProjection = useWorkerProjection(workerLeadId);
  const linkedWorkers = workerProjection.workers.filter((worker) =>
    isActiveWorkerStatus(worker.status),
  );

  const currentIndex = allTasks.findIndex((item) => item.session.id === selectedTaskId);
  const prevTask = currentIndex > 0 ? allTasks[currentIndex - 1] : null;
  const nextTask =
    currentIndex >= 0 && currentIndex < allTasks.length - 1 ? allTasks[currentIndex + 1] : null;

  const openInMain = async () => {
    if (isRemoteHost && effectiveDeviceId) {
      const existing = remoteProjectsStore.getSessionDeviceId(selectedTaskId);
      if (existing && existing !== effectiveDeviceId) return;
      remoteProjectsStore.pinSessionOrigin(effectiveDeviceId, selectedTaskId);
    }
    const route = await resolveSessionRoute(selectedTaskId, taskItem?.session);
    navigate(route);
  };

  const startRename = useCallback(() => {
    if (!taskItem?.session || remoteWritesBlocked) return;
    committedTitleRef.current = false;
    setEditTitleValue(taskItem.session.title?.trim() || t('bots.collab.backgroundTask'));
    setIsEditingTitle(true);
  }, [remoteWritesBlocked, t, taskItem?.session]);

  const commitRename = useCallback(
    async (raw: string) => {
      if (committedTitleRef.current) return;
      committedTitleRef.current = true;
      setIsEditingTitle(false);
      const session = taskItem?.session;
      if (!session) return;
      const trimmed = raw.trim();
      if (!trimmed || trimmed === (session.title ?? '').trim()) return;
      const oldTitle = session.title;
      patchLocal(session.id, { title: trimmed });
      try {
        await sessionService.patchMeta(session.id, { title: trimmed });
      } catch {
        toast.error(t('ccAgent.sidebar.renameFailed'));
        patchLocal(session.id, { title: oldTitle });
      }
    },
    [patchLocal, t, taskItem?.session],
  );

  const handleArchive = useCallback(async () => {
    const session = taskItem?.session;
    if (!session) return;
    if (canQueueOfflineSessionArchive(session)) {
      if (await readBindingActionState(session.id, session) === 'attached') {
        toast.warning(t('ccAgent.sidebar.archiveBlocked.attached'));
        return;
      }
      await queueOfflineArchive(session, undefined);
      return;
    }
    if (remoteWritesBlocked) return;
    await runSessionAction(session.id, 'archive', { activeSessionId: undefined });
  }, [queueOfflineArchive, remoteWritesBlocked, runSessionAction, t, taskItem?.session]);

  const handleUnarchive = useCallback(async () => {
    const session = taskItem?.session;
    if (!session) return;
    if (session.deviceLinkDeviceId && canQueueOfflineSessionArchive(session) && hasQueuedOfflineArchive(session)) {
      try {
        await removeOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
      } catch {
        toast.error(t('ccAgent.sidebar.unarchiveFailed'));
      }
      return;
    }
    if (remoteWritesBlocked) return;
    if (isHandledCompletedTask(session)) {
      await toggleInboxArchive(session);
      return;
    }
    await unarchiveSession(session.id);
  }, [remoteWritesBlocked, t, taskItem?.session, toggleInboxArchive, unarchiveSession]);

  const handleDelete = useCallback(async () => {
    const session = taskItem?.session;
    if (!session || remoteWritesBlocked) return;
    const confirmed = await confirm({
      title: t('ccAgent.sidebar.confirmDelete.title'),
      description:
        t('ccAgent.sidebar.confirmDelete.description') +
        (isOrcaLeadSession(session) ? ' ' + t('ccAgent.sidebar.confirmDelete.collaborationHint') : ''),
      confirmText: t('ccAgent.sidebar.confirmDelete.confirm'),
      cancelText: t('ccAgent.sidebar.confirmDelete.cancel'),
      confirmVariant: 'destructive',
    });
    if (!confirmed) return;
    if (await runSessionAction(session.id, 'delete', { activeSessionId: undefined })) returnIfCurrentTask();
  }, [confirm, remoteWritesBlocked, returnIfCurrentTask, runSessionAction, t, taskItem?.session]);

  const completing = completingTaskKeys.has(taskOriginKey);
  const handleCompleteOrRestore = useCallback(async () => {
    const session = taskItem?.session;
    const key = taskOriginKey;
    if (!session || completingKeysRef.current.has(key)) return;
    completingKeysRef.current.add(key);
    setCompletingTaskKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      if (session.status === 'archived' || isHandledCompletedTask(session)) {
        await toggleInboxArchive(session);
        return;
      }
      const outcome = await handlePartnerTaskAction(session, 'complete');
      if (outcome === 'handled' || outcome === 'marked-read') {
        returnIfCurrentTask();
      }
    } finally {
      completingKeysRef.current.delete(key);
      setCompletingTaskKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, [handlePartnerTaskAction, returnIfCurrentTask, taskItem?.session, taskOriginKey, toggleInboxArchive]);

  const handleOpenWorkdir = useCallback(async () => {
    const dirPath = taskItem?.session.worktreePath ?? taskItem?.session.workingDir;
    if (!dirPath || isRemoteHost || taskItem?.session.remoteHostId) return;
    const result = await window.electronAPI.openPath(dirPath);
    if (shouldShowOpenPathError(result)) {
      toast.error(t('bots.glance.openFailed'));
    }
  }, [isRemoteHost, t, taskItem?.session.remoteHostId, taskItem?.session.workingDir, taskItem?.session.worktreePath]);

  const title =
    taskItem?.session.title?.trim() ||
    (taskItem ? t('bots.collab.backgroundTask') : t('ccAgent.common.loading'));
  const harness = taskItem ? botTaskHarnessLabel(taskItem.session) : null;
  const liveDetail = taskItem ? botTaskLiveDetail(taskItem, t) : null;
  const age = taskItem ? formatBotListTimestamp(taskItem.activityAt, Date.now(), t) : '';
  const deviceLabel = taskItem?.session.deviceLinkDeviceName?.trim() || null;
  const fullWorkdirPath = taskItem?.session.worktreePath ?? taskItem?.session.workingDir ?? null;
  const folderName = workdirBasename(fullWorkdirPath);
  const canOpenWorkdir = Boolean(fullWorkdirPath && !isRemoteHost && !taskItem?.session.remoteHostId);
  const goalText =
    delegation?.objective?.trim() || delegation?.resultSummary?.trim() || null;
  const sourceLabel = taskItem?.session.imChannel
    ? taskItem.session.imChannel
    : t('bots.workspace.homeChatWithPartner', { name: bot.name });

  const statusText = status === null ? null : !taskItem
    ? t('ccAgent.common.loading')
    : status === 'error'
      ? t('bots.collab.status.failed')
      : status === 'awaiting'
        ? t('bots.avatarStatus.awaiting')
        : status === 'running'
          ? t('bots.workspace.inProgress')
          : status === 'snoozed'
            ? t('ccAgent.sidebar.inbox.snoozed')
            : status === 'pending'
              ? (taskItem.unreadDone ? t('bots.glance.unread') : null)
              : t('bots.workspace.done');

  const showInboxActions = taskItem?.bucket !== 'working';
  const canSnoozeTask = Boolean(
    taskItem?.session &&
      taskItem.session.status === 'active' &&
      !isEmptyDraftSession(taskItem.session) &&
      !isSharedTaskPeer(taskItem.session.deviceLinkDeviceId ?? ''),
  );
  const canCompleteOrRestore = Boolean(taskItem?.session && canToggleTaskArchive(taskItem.session));
  const isArchivedTask = Boolean(
    taskItem && (taskItem.session.status === 'archived' || isHandledCompletedTask(taskItem.session)),
  );
  const completeOrRestoreLabel = isArchivedTask
    ? t('ccAgent.sidebar.inbox.restore')
    : t('ccAgent.sidebar.inbox.complete');

  return (
    <div
      ref={paneRef}
      data-testid="bot-glance-task-detail"
      className="app-wallpaper-surface flex h-full min-h-0 w-full flex-col bg-[var(--surface)]"
    >
      <div
        data-testid="bot-glance-task-header"
        className="[container-type:inline-size] shrink-0 border-b border-[var(--border-default)]"
      >
        <div className="flex h-10 items-center justify-between gap-1.5 px-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            <Tip text={t('bots.glance.tabTitle')}>
              <button
                type="button"
                data-testid="bot-glance-back"
                onClick={onBack}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <ArrowLeft size={13} aria-hidden />
                <span className="whitespace-nowrap">{t('rightSidebar.backgroundTasks.back')}</span>
              </button>
            </Tip>

            <span className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-tertiary)]">
              <BotAvatar bot={bot} size="xs" />
              <span className="truncate">{bot.name}</span>
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <PluginUiSlot
              position="session.header"
              sessionId={selectedTaskId}
              disabled={Boolean(taskItem?.session.remoteHostId || isRemoteHost)}
            />

            {showInboxActions && canSnoozeTask && taskItem?.session ? (
              <BotTaskDetailSnoozeButton
                key={taskOriginKey}
                session={taskItem.session}
                onSnoozed={returnIfCurrentTask}
              />
            ) : null}

            {showInboxActions && canCompleteOrRestore && taskItem?.session ? (
              <Tip text={completeOrRestoreLabel}>
                <button
                  type="button"
                  data-testid="bot-glance-task-complete"
                  aria-label={completeOrRestoreLabel}
                  disabled={completing}
                  onClick={() => void handleCompleteOrRestore()}
                  className={cn(
                    'inline-flex h-7 w-7 shrink-0 items-center justify-center gap-1 rounded-lg border border-[var(--border-default)] px-0 text-12 font-medium transition-colors disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [@container(min-width:440px)]:w-auto [@container(min-width:440px)]:px-2',
                    isArchivedTask
                      ? 'bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                      : 'bg-[var(--surface-chip)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
                  )}
                >
                  {isArchivedTask ? (
                    <RotateCcw size={13} aria-hidden />
                  ) : (
                    <Check size={13} aria-hidden />
                  )}
                  <span className="hidden whitespace-nowrap [@container(min-width:440px)]:inline">
                    {completeOrRestoreLabel}
                  </span>
                </button>
              </Tip>
            ) : null}

            {taskItem?.session ? (
              <DropdownMenu
                open={menuOpen}
                onOpenChange={(open) => {
                  setMenuOpen(open);
                  if (open) {
                    prefetchDirtyWorktreeForRemoval(
                      taskItem.session.id,
                      taskItem.session.deviceLinkDeviceId,
                    );
                  }
                }}
              >
                <DropdownMenuTrigger asChild>
                  <Tip text={t('ccAgent.sessionHeader.moreActions')}>
                    <button
                      ref={menuTriggerRef}
                      type="button"
                      data-testid="bot-glance-task-menu"
                      aria-label={t('ccAgent.sessionHeader.moreActions')}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      <Ellipsis size={14} aria-hidden />
                    </button>
                  </Tip>
                </DropdownMenuTrigger>
                <TeammateSessionMenu
                  key={`${taskItem.session.deviceLinkDeviceId ?? ''}:${taskItem.session.id}`}
                  session={taskItem.session}
                  open={menuOpen}
                  onCloseMenu={() => setMenuOpen(false)}
                  returnFocus={() => menuTriggerRef.current?.focus()}
                  onStartRename={startRename}
                  onDeleteSuccess={returnIfCurrentTask}
                  fallbackAction={(_id, action) => action === 'archive'
                    ? handleArchive()
                    : action === 'unarchive' ? handleUnarchive() : handleDelete()}
                />
              </DropdownMenu>
            ) : null}

            {!isSidebarWindow() ? (
              <Tip text={t('bots.workspace.openInMain')}>
                <button
                  type="button"
                  data-testid="bot-glance-open-in-main"
                  aria-label={t('bots.workspace.openInMain')}
                  onClick={() => void openInMain()}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <ArrowUpRight size={14} aria-hidden />
                </button>
              </Tip>
            ) : null}
          </div>
        </div>
      </div>

      <div className="shrink-0 border-b border-[var(--border-default)] px-4 py-3">
        {isEditingTitle && taskItem?.session ? (
          <SessionRenameInput
            sessionId={taskItem.session.id}
            value={editTitleValue}
            onValueChange={setEditTitleValue}
            onCommit={(raw) => void commitRename(raw)}
            onCancel={() => {
              committedTitleRef.current = true;
              setIsEditingTitle(false);
            }}
            containerClassName="w-full"
            inputClassName="h-7 text-14 font-semibold text-[var(--text-primary)]"
          />
        ) : (
          <h2
            title={title}
            onDoubleClick={taskItem?.session && !remoteWritesBlocked ? startRename : undefined}
            className="line-clamp-2 break-words text-14 font-semibold leading-[1.36] text-[var(--text-primary)]"
          >
            {title}
          </h2>
        )}

        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-11 leading-[1.4] text-[var(--text-tertiary)]">
          {statusText !== null ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              {taskItem ? (
                <BotTaskStatusIcon status={status} unread={taskItem.unreadDone} size={12} />
              ) : (
                <Spinner size={12} className="text-[var(--text-tertiary)]" aria-hidden />
              )}
              <span>{statusText}</span>
            </span>
          ) : null}
          {liveDetail ? (
            <>
              <span aria-hidden>·</span>
              <span className="truncate text-[var(--text-secondary)]">{liveDetail}</span>
            </>
          ) : null}
          {harness ? (
            <>
              <span aria-hidden>·</span>
              <span>{harness}</span>
            </>
          ) : null}
          {deviceLabel ? (
            <>
              <span aria-hidden>·</span>
              <span>{deviceLabel}</span>
            </>
          ) : null}
          {age ? (
            <>
              <span aria-hidden>·</span>
              <span className="tabular-nums">{age}</span>
            </>
          ) : null}
        </div>

        {linkedWorkers.length > 0 || pullRequests.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5" data-testid="bot-detail-chips">
            {linkedWorkers.map((worker) => (
              <button
                key={worker.workerId}
                type="button"
                onClick={() => void openInMain()}
                className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-11 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)]"
              >
                <BotTaskStatusIcon
                  status={worker.status === 'running' ? 'running' : 'done'}
                  size={11}
                />
                <span className="truncate">{worker.label || worker.role}</span>
                {worker.label && worker.role ? (
                  <span className="shrink-0 font-normal text-[var(--text-tertiary)]">
                    {worker.role}
                  </span>
                ) : null}
              </button>
            ))}
            {pullRequests.map((pr) => {
              const result = statuses.get(prStatusKey(pr));
              const confirmed = result?.ok ? result : successfulStatuses.get(prStatusKey(pr));
              const kind = confirmed?.ok ? confirmed.status : null;
              const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
              return (
                <Tip key={prStatusKey(pr)} text={`${pr.owner}/${pr.repo} ${prNumberLabel(pr)}`}>
                <button
                  type="button"
                  onClick={() => void window.electronAPI.openExternal(sessionPrUrl(pr))}
                  className="inline-flex h-6 max-w-full items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-11 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <Icon
                    size={12}
                    aria-hidden
                    style={{
                      color: prStatusColor(kind, confirmed?.ok ? confirmed.conflicts : null),
                    }}
                  />
                  <span className="truncate font-mono">
                    {prKindLabel(pr)} {prNumberLabel(pr)}
                  </span>
                </button>
                </Tip>
              );
            })}
          </div>
        ) : null}

        <dl
          data-testid="bot-detail-metadata"
          className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-11 leading-[1.45]"
        >
          {taskItem ? <BotTaskModelMetadata session={taskItem.session} deviceId={viewedDeviceId} /> : null}
          <dt className="text-[var(--text-tertiary)]">{t('bots.workspace.metaSource')}</dt>
          <dd className="min-w-0">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex max-w-full items-center gap-1 text-[var(--text-primary)] hover:underline"
            >
              <Home size={11} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              <span className="truncate">{sourceLabel}</span>
            </button>
          </dd>
          {folderName ? (
            <>
              <dt className="text-[var(--text-tertiary)]">{t('bots.workspace.metaWorkspace')}</dt>
              <dd className="min-w-0">
                {canOpenWorkdir ? (
                  <Tip text={fullWorkdirPath ?? folderName}>
                  <button
                    type="button"
                    onClick={() => void handleOpenWorkdir()}
                    className="block max-w-full truncate font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline"
                  >
                    {folderName}
                  </button>
                  </Tip>
                ) : (
                  <span
                    title={fullWorkdirPath ?? undefined}
                    className="block truncate font-mono text-[var(--text-secondary)]"
                  >
                    {folderName}
                  </span>
                )}
              </dd>
            </>
          ) : null}
          {goalText ? (
            <>
              <dt className="text-[var(--text-tertiary)]">{t('bots.workspace.metaGoal')}</dt>
              <dd className="line-clamp-2 text-[var(--text-secondary)]">{goalText}</dd>
            </>
          ) : null}
        </dl>
      </div>

      <div className="chat-rail-compact min-h-0 flex-1">
        {isSidebarWindow() ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-13 text-[var(--text-secondary)]">
              {t('bots.workspace.separateWindowNotice')}
            </p>
            <Button variant="secondary" size="sm" onClick={onBack}>
              {t('bots.glance.tabTitle')}
            </Button>
          </div>
        ) : !originReady ? (
          <div className="flex h-full w-full items-center justify-center">
            <Spinner
              size={18}
              className="text-[var(--text-tertiary)]"
              role="status"
              aria-label={t('ccAgent.common.loading')}
            />
          </div>
        ) : (
          <CCAgentSessionView
            key={selectedTaskId}
            sessionIdProp={selectedTaskId}
            sessionSnapshotProp={taskItem?.session ?? null}
            compact
            compactToolbar
            embeddedDetail
            viewVisible={viewVisible}
            navigationMode="sidebar-embedded"
            sidebarTargetSessionId={rootSessionId}
          />
        )}
      </div>

      {allTasks.length > 1 && currentIndex >= 0 ? (
        <div className="flex h-8 shrink-0 items-center justify-between border-t border-[var(--border-default)] px-3 text-11 text-[var(--text-tertiary)]">
          <span className="tabular-nums">
            {currentIndex + 1} / {allTasks.length}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!prevTask}
              aria-label={t('bots.workspace.prevTask')}
              onClick={() =>
                prevTask &&
                onSelectTask(prevTask.session.id, prevTask.session.deviceLinkDeviceId ?? null)
              }
              className={cn(
                'inline-flex h-6 items-center gap-0.5 rounded-full px-1.5 text-11 transition-colors',
                'enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40',
              )}
            >
              <ChevronUp size={12} aria-hidden />
              <span>{t('bots.workspace.prevShort')}</span>
            </button>
            <button
              type="button"
              disabled={!nextTask}
              aria-label={t('bots.workspace.nextTask')}
              onClick={() =>
                nextTask &&
                onSelectTask(nextTask.session.id, nextTask.session.deviceLinkDeviceId ?? null)
              }
              className={cn(
                'inline-flex h-6 items-center gap-0.5 rounded-full px-1.5 text-11 transition-colors',
                'enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40',
              )}
            >
              <ChevronDown size={12} aria-hidden />
              <span>{t('bots.workspace.nextShort')}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
