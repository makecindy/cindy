import { useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  parseSharedTaskPeer,
  SHARED_TASK_HOST_CHANNEL,
  type SharedTaskHostState,
} from '@cindy/device-link';
import { hasPendingSessionInterruption } from '@cindy/maker-shared/session-activity';
import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import type { Session } from '@/lib/ccAgent.types';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import { makerChatStore } from '@/lib/makerChatStore';
import { isArchivedOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import {
  clearSessionAttention,
  markSessionUnread,
  useSessionAttentionKind,
} from '@/lib/sessionAttentionStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { useOrcaLeadWorkerAttention } from '../lib/orcaLeadWorkerAttention';
import { SharedTaskButton } from '@/features/device-link/SharedTaskButton';
import {
  SharedTaskExitDialog,
  type SharedTaskExitTarget,
} from '@/features/device-link/SharedTaskExitDialog';
import { useAuth } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { declaredGhostControlPoints } from '../../../../shared/ghost';
import { isRuntimePluginPoint } from '../../../../shared/pluginRuntime';
import { sharedTaskErrorKey } from '@/features/device-link/sharedTaskCompatibility';
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from '@/components/ui/dropdown-menu';
import { isEmptyDraftSession } from '../lib/sessionDisplayTitle';
import { AddRemoteProjectDialog } from '@/components/new-chat/AddRemoteProjectDialog';
import { TaskMoveSubmenu, moveRemoteTaskProject, moveRemoteTaskProjectWhenIdle } from './TaskMoveSubmenu';
import { TaskBuddyAssignSubmenu } from './TaskBuddyAssignSubmenu';
import { isTaskTurnRunning } from './runningTaskMove';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SessionSnoozeCustomDialog, SessionSnoozeSubmenu, type SnoozeAction } from './SessionSnoozeAction';
import { TaskMoveDialog } from './TaskMoveDialog';
import { canContinueElsewhere, continueElsewhereBlockedReason } from './taskMoveClient';
import { TaskRuntimePluginsDialog } from './TaskRuntimePluginsDialog';
import { SessionProjectSettingsDialog } from './SessionProjectMenuButton';
import { setSessionNotificationsMuted } from './sessionNotificationMute';
import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { useAllProjectInfo } from '../hooks/useProjectInfo';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import { readPluginUiEntries, PluginUiSessionMenuItems } from '@/cindy-brain/PluginUiContributions';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { canOpenSideChat } from '@/features/right-sidebar/lib/sideChatEligibility';
import { isSidebarWindow } from '@/lib/sidebarWindow';

const TASK_MENU_COLLISION_PADDING = { top: 58, right: 8, bottom: 8, left: 8 };
const openingSideChatKeys = new Set<string>();

interface Props {
  session: Session;
  open: boolean;
  writeBlocked: boolean;
  snoozeAction?: SnoozeAction;
  allowSnoozeWhenWriteBlocked?: boolean;
  allowUnarchiveWhenWriteBlocked?: boolean;
  allowArchiveWhenWriteBlocked?: boolean;
  allowDeleteWhenWriteBlocked?: boolean;
  sideOffset?: number;
  returnFocus: () => void;
  restoreFocusOnEscape?: boolean;
  onRename: () => void;
  onPin: () => void;
  onArchive: () => void;
  onUnarchive: () => void;
  onDelete: () => void;
  onOpenInNewWindow: () => void;
  openInNewWindowShortcut?: string;
  shortcuts?: Partial<
    Record<'pin' | 'snooze' | 'rename' | 'mute' | 'archive' | 'delete' | 'openInNewWindow', string>
  >;
  showActiveTaskShortcuts?: boolean;
  archiveShortcutEnabled?: boolean;
  hasUnreadOrBusyState?: boolean;
  move: ReactNode;
  tags: ReactNode | ((shortcut: string | undefined) => ReactNode);
  copy: ReactNode | ((shortcut: string | undefined) => ReactNode);
  exportShare: ReactNode;
  statusNotice?: ReactNode;
  teammateTask?: boolean;
  contextItems?: ReactNode;
  contextMenuEvents?: Pick<ComponentProps<typeof DropdownMenuContent>,
    'onPointerDownCapture' | 'onPointerUpCapture' | 'onClickCapture' | 'onCloseAutoFocus'>;
}

type TaskMenuDialog =
  | { kind: 'custom-snooze' }
  | { kind: 'manage' }
  | { kind: 'migration'; deviceId?: string }
  | { kind: 'browse-project' }
  | { kind: 'runtime-plugins' }
  | { kind: 'project-settings' }
  | SharedTaskExitTarget;

const skipSubscription = () => () => {};

export function isUnlandedCreationPreview(session: Pick<Session, 'id' | 'deviceLinkDeviceId'>): boolean {
  const deviceId = session.deviceLinkDeviceId;
  if (!deviceId) return false;
  const preview = remoteProjectsStore.getCreationPreview(session.id);
  if (!preview || preview.handedOff || preview.row.deviceLinkDeviceId !== deviceId) return false;
  return !remoteProjectsStore.getDeviceSessions(deviceId).some(row => row.id === session.id);
}

export function SessionTaskMenu(props: Props) {
  const [dialog, setDialog] = useState<TaskMenuDialog | null>(null);
  if (!props.open && !dialog) return null;
  return <ActiveSessionTaskMenu {...props} dialog={dialog} setDialog={setDialog} />;
}

function ActiveSessionTaskMenu({
  session,
  open,
  writeBlocked,
  snoozeAction,
  allowSnoozeWhenWriteBlocked = false,
  allowUnarchiveWhenWriteBlocked = false,
  allowArchiveWhenWriteBlocked = false,
  allowDeleteWhenWriteBlocked = false,
  sideOffset = 4,
  returnFocus,
  restoreFocusOnEscape = false,
  onRename,
  onPin,
  onArchive,
  onUnarchive,
  onDelete,
  onOpenInNewWindow,
  openInNewWindowShortcut,
  shortcuts,
  showActiveTaskShortcuts = false,
  archiveShortcutEnabled = true,
  hasUnreadOrBusyState = false,
  move,
  tags,
  copy,
  exportShare,
  statusNotice,
  teammateTask = false,
  contextItems,
  contextMenuEvents,
  dialog,
  setDialog,
}: Props & {
  dialog: TaskMenuDialog | null;
  setDialog: (dialog: TaskMenuDialog | null) => void;
}) {
  const { t } = useTranslation();
  const confirmThree = useOptionalConfirmDialog()?.confirmThree;
  const { local: localProjectInfo, remote: remoteProjectInfo } = useAllProjectInfo();
  const projectNotificationsMuted = isSessionProjectNotificationsMuted(
    session,
    remoteProjectInfo,
    { localSnapshot: localProjectInfo },
  );
  const { dataOwnerId } = useAuth();
  const ownerGeneration = getDataOwnerGeneration().generation;
  const peer = parseSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  const guest = peer?.role === 'host';
  const previewOnly = useSyncExternalStore(
    open && session.deviceLinkDeviceId ? remoteProjectsStore.subscribe : skipSubscription,
    () => isUnlandedCreationPreview(session),
  );
  const [sharing, setSharing] = useState<SharedTaskHostState | null>(null);
  const [copying, setCopying] = useState(false);
  const copyPending = useRef(false);
  const copyEpoch = useRef(0);
  useEffect(() => {
    copyPending.current = false;
    setCopying(false);
    return () => {
      copyEpoch.current++;
    };
  }, [dataOwnerId, ownerGeneration]);
  useEffect(() => {
    if (!open || guest || previewOnly || session.status !== 'active') return;
    let disposed = false;
    const owner = getDataOwnerGeneration();
    setSharing(null);
    const command = { action: 'state' as const, sessionId: session.id };
    const load = async () => {
      try {
        const result = (await (session.deviceLinkDeviceId
          ? window.electronAPI.deviceLink.invoke(
              session.deviceLinkDeviceId,
              SHARED_TASK_HOST_CHANNEL,
              [command],
            )
          : window.electronAPI.sharedTask.host(command))) as SharedTaskHostState;
        if (!disposed && isDataOwnerGenerationCurrent(owner)) setSharing(result);
      } catch {
        return;
      }
    };
    void load();
    return () => {
      disposed = true;
    };
  }, [
    open,
    guest,
    previewOnly,
    session.id,
    session.status,
    session.deviceLinkDeviceId,
    dataOwnerId,
    ownerGeneration,
  ]);
  const hosted = sharing?.detail?.status === 'active' ? sharing.detail : null;
  const copyInvitation = async () => {
    if (!hosted || copyPending.current) return;
    copyPending.current = true;
    setCopying(true);
    const owner = getDataOwnerGeneration();
    const captured = copyEpoch.current;
    const current = () => captured === copyEpoch.current && isDataOwnerGenerationCurrent(owner);
    try {
      const command = { action: 'invite' as const, sharedTaskId: hosted.sharedTaskId };
      const result = (await (session.deviceLinkDeviceId
        ? window.electronAPI.deviceLink.invoke(
            session.deviceLinkDeviceId,
            SHARED_TASK_HOST_CHANNEL,
            [command],
          )
        : window.electronAPI.sharedTask.host(command))) as { invitation: string; invitationLink?: string };
      if (!current()) return;
      try {
        await navigator.clipboard.writeText(result.invitationLink
          ? t('sharedTask.invitationMessage', { title: hosted.title || session.title, link: result.invitationLink })
          : result.invitation);
      } catch {
        if (current()) toast.error(t('sharedTask.invitationCopyFailed'));
        return;
      }
      if (current()) toast.success(t('sharedTask.invitationCopied'));
    } catch (error) {
      if (current()) toast.error(t(sharedTaskErrorKey(error)));
    } finally {
      if (current()) {
        copyPending.current = false;
        setCopying(false);
      }
    }
  };
  const openSharing = () => {
    if (guest && peer)
      setDialog({
        kind: 'leave',
        sharedTaskId: peer.sharedTaskId,
        title: session.title,
        peer: session.deviceLinkDeviceId!,
      });
    else if (hosted)
      setDialog({
        kind: 'close',
        sharedTaskId: hosted.sharedTaskId,
        title: session.title,
        hostDeviceId: session.deviceLinkDeviceId || undefined,
        owned: hosted.ownerAccountId && hosted.hostDeviceId && hosted.sessionId === session.id
            && (!session.deviceLinkDeviceId || hosted.hostDeviceId === session.deviceLinkDeviceId)
          ? { ...hosted, local: !session.deviceLinkDeviceId }
          : undefined,
      });
    else setDialog({ kind: 'manage' });
  };
  const dismissDialog = () => {
    setDialog(null);
    requestAnimationFrame(returnFocus);
  };
  const { mode: taskListMode } = useTaskListMode();
  const archived = session.status === 'archived';
  const handledCompleted = (taskListMode === 'inbox' || teammateTask) && isHandledCompletedTask(session);
  const empty = isEmptyDraftSession(session);
  const pinned = session.pinnedAt != null;
  const pluginPage = session.source === 'plugin-page';
  const ownerActionsBlocked = writeBlocked || guest;
  const metadataActionsBlocked = ownerActionsBlocked || previewOnly;
  const ownAttentionKind = useSessionAttentionKind(session.id, session.deviceLinkDeviceId);
  const orcaWorkerAttentionKind = useOrcaLeadWorkerAttention(session.orcaRole === 'lead').get(session.id);
  const remoteActivity = useRemoteSessionActivity(session.id, session.deviceLinkDeviceId);
  const localIslandActivity = useAgentIslandActivity(session.deviceLinkDeviceId ? '' : session.id);
  const isRunningOrPendingLocal = useSyncExternalStore(
    makerChatStore.subscribeAll,
    () => {
      if (session.deviceLinkDeviceId) return false;
      const info = makerChatStore.getRunningSnapshot().get(session.id);
      return Boolean(
        info &&
          (info.isRunning ||
            info.hasError ||
            info.hasPendingAskUser ||
            info.hasPendingPermission ||
            info.hasPendingPlanReview ||
            info.hasPendingPluginSetup ||
            info.hasPendingInputHandoff ||
            info.hasActionableInputHandoff),
      );
    },
    () => false,
  );
  const hasActiveOrUnreadLocalIsland =
    !session.deviceLinkDeviceId &&
    localIslandActivity != null &&
    (localIslandActivity.attention === true ||
      localIslandActivity.phase === 'running' ||
      localIslandActivity.phase === 'needs-interaction');
  const alreadyUnreadOrBusy =
    hasUnreadOrBusyState ||
    ownAttentionKind !== undefined ||
    orcaWorkerAttentionKind !== undefined ||
    remoteActivity !== undefined ||
    isRunningOrPendingLocal ||
    hasActiveOrUnreadLocalIsland ||
    hasPendingSessionInterruption(session);
  const canMarkUnread =
    !guest &&
    !archived &&
    !empty &&
    !pluginPage &&
    !previewOnly &&
    !alreadyUnreadOrBusy &&
    !(session.deviceLinkDeviceId && writeBlocked);
  const handleMarkUnread = () => {
    markSessionUnread(session.id, {
      deviceId: session.deviceLinkDeviceId ?? undefined,
      holdWhileViewed: showActiveTaskShortcuts,
    });
  };
  const canSnooze =
    snoozeAction && !archived && (!metadataActionsBlocked || (allowSnoozeWhenWriteBlocked && !guest && !previewOnly));
  useEffect(() => {
    if (!canSnooze && dialog?.kind === 'custom-snooze') setDialog(null);
  }, [canSnooze, dialog, setDialog]);
  const showRuntimePlugins = !pluginPage && !session.deviceLinkDeviceId && (
    session.runtimePluginsSelected === true || readInstalledGhostsSnapshot().some(ghost =>
      declaredGhostControlPoints(ghost.manifest).some(isRuntimePluginPoint))
  );
  const pluginActions = !pluginPage && !guest && !session.deviceLinkDeviceId ? readPluginUiEntries('session.menu') : [];
  const taskProjectInfo = session.deviceLinkDeviceId
    ? remoteProjectInfo.get(session.deviceLinkDeviceId)
    : localProjectInfo;
  const showProjectSettings = !teammateTask && session.workspaceKind === 'project' && !peer &&
    (taskProjectInfo?.settingsVersion ?? 0) >= 6;
  const showSideChat =
    !guest &&
    !pluginPage &&
    !archived &&
    !empty &&
    !session.remoteHostId &&
    !isSidebarWindow() &&
    canOpenSideChat(session);
  const pinShortcut = useAppShortcutDisplay('toggle-task-pin');
  const snoozeShortcut = useAppShortcutDisplay('snooze-task');
  const renameShortcut = useAppShortcutDisplay('rename-task');
  const muteShortcut = useAppShortcutDisplay('toggle-task-mute');
  const tagsShortcut = useAppShortcutDisplay('edit-task-tags');
  const copyShortcut = useAppShortcutDisplay('copy-session-link');
  const archiveShortcut = useAppShortcutDisplay('archive-or-complete-task');
  const deleteShortcut = useAppShortcutDisplay('delete-task');
  const openNewWindowKeyShortcut = useAppShortcutDisplay('open-task-new-window');
  const effectiveShortcuts = showActiveTaskShortcuts
    ? {
        pin: shortcuts?.pin ?? (pinShortcut || undefined),
        snooze: shortcuts?.snooze ?? (snoozeShortcut || undefined),
        rename: shortcuts?.rename ?? (renameShortcut || undefined),
        mute: shortcuts?.mute ?? (muteShortcut || undefined),
        archive:
          shortcuts?.archive ??
          (archiveShortcutEnabled ? archiveShortcut || undefined : undefined),
        delete: shortcuts?.delete ?? (deleteShortcut || undefined),
        openInNewWindow: shortcuts?.openInNewWindow ?? (openNewWindowKeyShortcut || undefined),
      }
    : shortcuts;
  const effectiveTagsShortcut = showActiveTaskShortcuts ? tagsShortcut || undefined : undefined;
  const effectiveCopyShortcut = showActiveTaskShortcuts ? copyShortcut || undefined : undefined;
  const shortcutForKey = (key: string): string | undefined => {
    switch (key) {
      case 'pin':
      case 'unpin':
        return effectiveShortcuts?.pin;
      case 'rename':
        return effectiveShortcuts?.rename;
      case 'archived':
        return effectiveShortcuts?.archive;
      case 'delete':
        return effectiveShortcuts?.delete;
      case 'openInNewWindow':
        return openInNewWindowShortcut ?? effectiveShortcuts?.openInNewWindow;
      default:
        return undefined;
    }
  };
  const suppressCloseAutoFocusRef = useRef(false);
  const handleRenameSelect = () => {
    suppressCloseAutoFocusRef.current = true;
    onRename();
  };
  const handleOpenSideChat = () => {
    const key = `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
    if (metadataActionsBlocked || openingSideChatKeys.has(key)) return;
    suppressCloseAutoFocusRef.current = true;
    openingSideChatKeys.add(key);
    void import('@/features/right-sidebar/lib/openSideChatTab')
      .then(({ openSideChatTab }) =>
        openSideChatTab(session.id, {
          deviceId: session.deviceLinkDeviceId ?? null,
          parentSession: session,
          activateTargetSession: true,
        }),
      )
      .catch(() => {
        toast.error(t('chat.sideChat.failed'));
      })
      .finally(() => {
        openingSideChatKeys.delete(key);
      });
  };
  const item = (key: string, action: () => void, disabled = false) => {
    const shortcut = shortcutForKey(key);
    return (
      <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={disabled} onSelect={action}>
        {t(`ccAgent.sidebar.sessionMenu.${key}`)}
        {shortcut ? <DropdownMenuShortcut aria-hidden>{shortcut}</DropdownMenuShortcut> : null}
      </DropdownMenuItem>
    );
  };
  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (!restoreFocusOnEscape || event.defaultPrevented) return;
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) returnFocus();
    });
  };
  const separator = <DropdownMenuSeparator />;
  return (
    <div
      className="contents"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
    >
      <DropdownMenuContent
        {...contextMenuEvents}
        data-testid={teammateTask && contextMenuEvents ? 'bot-nested-task-context-menu' : undefined}
        align="start"
        sideOffset={sideOffset}
        collisionPadding={TASK_MENU_COLLISION_PADDING}
        className="flex max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-32 flex-col"
        onEscapeKeyDown={handleEscapeKeyDown}
        onClick={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          if (dialog || suppressCloseAutoFocusRef.current) {
            event.preventDefault();
            suppressCloseAutoFocusRef.current = false;
          } else {
            contextMenuEvents?.onCloseAutoFocus?.(event);
          }
        }}
      >
        <div className="-mx-1 min-h-0 overflow-x-hidden overflow-y-auto px-1" data-task-menu-scroll>
          {statusNotice}
          {contextItems}
          {!guest && (
            <>
              {!teammateTask && !empty && (!archived || pinned) &&
                item(pinned ? 'unpin' : 'pin', onPin, metadataActionsBlocked)}
              {canSnooze && (
                <SessionSnoozeSubmenu
                  onEscapeKeyDown={handleEscapeKeyDown}
                  session={session}
                  action={snoozeAction}
                  shortcut={effectiveShortcuts?.snooze}
                  onCustom={() => setDialog({ kind: 'custom-snooze' })}
                />
              )}
              {canMarkUnread && item('markAsUnread', handleMarkUnread, false)}
              {item('rename', handleRenameSelect, metadataActionsBlocked)}
              {!archived && !empty && !session.deviceLinkDeviceId && (
                <DropdownMenuItem
                  className={MENU_ITEM_CLASS}
                  disabled={ownerActionsBlocked || projectNotificationsMuted}
                  onSelect={() => {
                    if (projectNotificationsMuted) return;
                    void setSessionNotificationsMuted(
                      session,
                      session.notificationsMuted !== true,
                    ).catch(() => toast.error(t('ccAgent.sidebar.muteNotificationsFailed')));
                  }}
                >
                  {t(
                    projectNotificationsMuted
                      ? 'ccAgent.sidebar.sessionMenu.muteNotifications'
                      : session.notificationsMuted
                        ? 'ccAgent.sidebar.sessionMenu.unmuteNotifications'
                        : 'ccAgent.sidebar.sessionMenu.muteNotifications',
                  )}
                  {projectNotificationsMuted ? (
                    <span className="ml-auto text-12 text-[var(--text-tertiary)]">
                      {t('ccAgent.sidebar.sessionMenu.mutedByProject')}
                    </span>
                  ) : effectiveShortcuts?.mute ? (
                    <DropdownMenuShortcut aria-hidden>{effectiveShortcuts.mute}</DropdownMenuShortcut>
                  ) : null}
                </DropdownMenuItem>
              )}
              {!teammateTask && !previewOnly && (typeof tags === 'function' ? tags(effectiveTagsShortcut) : tags)}
              {showRuntimePlugins && <DropdownMenuItem className={MENU_ITEM_CLASS}
                disabled={ownerActionsBlocked} onSelect={() => setDialog({ kind: 'runtime-plugins' })}>
                {t('runtimePlugins.title')}
              </DropdownMenuItem>}
              {separator}
            </>
          )}
          {pluginPage && (
            <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={writeBlocked && !guest}
              onSelect={() => { clearSessionAttention(session.id, { intent: 'explicit', deviceId: session.deviceLinkDeviceId }); }}>
              {t('agentIsland.native.markRead')}
            </DropdownMenuItem>
          )}
          {typeof copy === 'function' ? copy(effectiveCopyShortcut) : copy}
          {!previewOnly && session.status === 'active' &&
            (hosted && !guest ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
                  <span className="flex-1">{t('sharedTask.manageSharing')}</span>
                  <ChevronRight
                    size={14}
                    className="ml-2 shrink-0 text-[var(--cmd-palette-item-meta)]"
                    aria-hidden
                  />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent
                  onEscapeKeyDown={handleEscapeKeyDown}
                  sideOffset={4}
                  className="min-w-40"
                >
                  <DropdownMenuItem
                    className={MENU_ITEM_CLASS}
                    disabled={copying || writeBlocked}
                    onSelect={(event) => {
                      event.preventDefault();
                      void copyInvitation();
                    }}
                  >
                    {t('sharedTask.invite')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM_CLASS}
                    disabled={copying}
                    onSelect={() => setDialog({ kind: 'manage' })}
                  >
                    {t('sharedTask.manageMembers')}
                  </DropdownMenuItem>
                  {separator}
                  <DropdownMenuItem
                    className={MENU_ITEM_CLASS}
                    disabled={copying}
                    onSelect={openSharing}
                  >
                    {t('sharedTask.cancelSharing')}
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : (
              <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={openSharing}>
                {t(guest ? 'sharedTask.leaveShort' : 'sharedTask.title')}
              </DropdownMenuItem>
            ))}
          {!guest && (
            <>
              {!pluginPage && !archived && !empty && !session.remoteHostId && !session.taskMove && (
                <TaskMoveSubmenu
                  onEscapeKeyDown={handleEscapeKeyDown}
                  session={session}
                  disabled={metadataActionsBlocked}
                  localProjects={move}
                  onBrowseRemote={() => setDialog({ kind: 'browse-project' })}
                  onContinueElsewhere={
                    canContinueElsewhere(session)
                      ? (deviceId) => setDialog({ kind: 'migration', deviceId })
                      : undefined
                  }
                  continueElsewhereBlockedReason={continueElsewhereBlockedReason(session)}
                />
              )}
              {!pluginPage && (
                <TaskBuddyAssignSubmenu
                  session={session}
                  disabled={ownerActionsBlocked}
                  onEscapeKeyDown={handleEscapeKeyDown}
                />
              )}
              {!pluginPage && exportShare}
              {(!archived || pluginPage) && !empty && (
                <>
                  {separator}
                  {showSideChat && (
                    <DropdownMenuItem
                      className={MENU_ITEM_CLASS}
                      disabled={metadataActionsBlocked}
                      onSelect={handleOpenSideChat}
                    >
                      {t('chat.sideChat.title')}
                    </DropdownMenuItem>
                  )}
                  {!previewOnly && item('openInNewWindow', onOpenInNewWindow, ownerActionsBlocked)}
                </>
              )}
              {pluginActions.length > 0 && <PluginUiSessionMenuItems sessionId={session.id}
                disabled={ownerActionsBlocked || archived} className={MENU_ITEM_CLASS} />}
              {showProjectSettings && (
                <>
                  {separator}
                  <DropdownMenuItem
                    className={MENU_ITEM_CLASS}
                    onSelect={() => setDialog({ kind: 'project-settings' })}
                  >
                    {t('projectSettings.title')}
                  </DropdownMenuItem>
                </>
              )}
            </>
          )}
        </div>
        {!guest && (
          <div className="shrink-0" data-task-menu-footer>
            {separator}
            {archived || handledCompleted
              ? !isArchivedOrcaWorkerSession(session) && item('unarchive', onUnarchive, metadataActionsBlocked && !(allowUnarchiveWhenWriteBlocked && !guest && !previewOnly))
              : !empty && item('archived', onArchive, metadataActionsBlocked && !(allowArchiveWhenWriteBlocked && !guest && !previewOnly))}
            {item('delete', onDelete, ownerActionsBlocked && !allowDeleteWhenWriteBlocked)}
          </div>
        )}
      </DropdownMenuContent>
      {canSnooze && dialog?.kind === 'custom-snooze' && (
        <SessionSnoozeCustomDialog action={snoozeAction} session={session} onDismiss={dismissDialog} />
      )}
      {dialog?.kind === 'manage' && (
        <SharedTaskButton
          session={session}
          dialogControl={{
            onDismiss: () => setDialog(null),
            returnFocus,
          }}
        />
      )}
      {dialog?.kind === 'runtime-plugins' && <TaskRuntimePluginsDialog session={session} onDismiss={dismissDialog} />}
      {dialog?.kind === 'project-settings' && (
        <SessionProjectSettingsDialog session={session} onClose={dismissDialog} />
      )}
      {dialog?.kind === 'migration' && (
        <TaskMoveDialog
          session={session}
          initialDeviceId={dialog.deviceId}
          onDismiss={dismissDialog}
        />
      )}
      {dialog?.kind === 'browse-project' && session.deviceLinkDeviceId && (
        <AddRemoteProjectDialog
          open
          onOpenChange={(open) => {
            if (!open) dismissDialog();
          }}
          initialDeviceId={session.deviceLinkDeviceId}
          fixedDeviceId={session.deviceLinkDeviceId}
          title={t('ccAgent.sidebar.sessionMenu.moveToProject')}
          confirmText={t('ccAgent.sidebar.sessionMenu.moveToProject')}
          errorText={t('taskMove.failed')}
          onProjectAdded={async (target) => {
            if (target.kind !== 'device-link' || target.deviceId !== session.deviceLinkDeviceId)
              throw new Error('MIGRATION_ACCESS_REVOKED');
            if (confirmThree && isTaskTurnRunning([session.id], session.deviceLinkDeviceId))
              await moveRemoteTaskProjectWhenIdle(session, target.path, [], confirmThree, t);
            else await moveRemoteTaskProject(session, target.path);
          }}
        />
      )}
      {dialog &&
        dialog.kind !== 'browse-project' &&
        dialog.kind !== 'custom-snooze' &&
        dialog.kind !== 'manage' &&
        dialog.kind !== 'migration' &&
        dialog.kind !== 'runtime-plugins' &&
        dialog.kind !== 'project-settings' && (
          <SharedTaskExitDialog
            target={dialog}
            onDismiss={dismissDialog}
            onComplete={dismissDialog}
          />
        )}
    </div>
  );
}
