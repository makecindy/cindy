import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  parseSharedTaskPeer,
  SHARED_TASK_HOST_CHANNEL,
  type SharedTaskHostState,
} from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { clearSessionAttention } from '@/lib/sessionAttentionStore';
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
import { TaskMoveSubmenu, moveRemoteTaskProject } from './TaskMoveSubmenu';
import { SessionSnoozeCustomDialog, SessionSnoozeSubmenu, type SnoozeAction } from './SessionSnoozeAction';
import { TaskMoveDialog } from './TaskMoveDialog';
import { canContinueElsewhere } from './taskMoveClient';
import { TaskRuntimePluginsDialog } from './TaskRuntimePluginsDialog';
import { SessionProjectSettingsDialog } from './SessionProjectMenuButton';
import { setSessionNotificationsMuted } from './sessionNotificationMute';
import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { useAllProjectInfo } from '../hooks/useProjectInfo';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import { readPluginUiEntries, PluginUiSessionMenuItems } from '@/cindy-brain/PluginUiContributions';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';

// Native window dragging ignores portal stacking. Leave 8px below the 50px drag
// strip so the first item remains clickable when a tall menu flips upward.
const TASK_MENU_COLLISION_PADDING = { top: 58, right: 8, bottom: 8, left: 8 };

interface Props {
  session: Session;
  open: boolean;
  writeBlocked: boolean;
  snoozeAction?: SnoozeAction;
  /** 收件箱离线待同步队列允许对断线的同账号远端任务执行「稍后处理 / 取回」。 */
  allowSnoozeWhenWriteBlocked?: boolean;
  /** 离线待同步队列允许撤销本机暂存的离线「完成」或「归档」（取消归档）。 */
  allowUnarchiveWhenWriteBlocked?: boolean;
  /** 所属电脑离线时，「归档」记成离线待同步意图，上线后补做。 */
  allowArchiveWhenWriteBlocked?: boolean;
  sideOffset?: number;
  returnFocus: () => void;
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
  /**
   * 仅在菜单实际展开后订阅当前激活任务的快捷键，避免侧栏大量闲置任务行各自持有订阅。
   * 仅应对当前激活任务开启（键盘快捷键作用于当前打开的任务，非激活侧栏行不得误标）。
   */
  showActiveTaskShortcuts?: boolean;
  /** 为 false 时（如收件箱模式下 ⌘E 语义为「完成」而非「归档」）不在「归档」项展示该快捷键。 */
  archiveShortcutEnabled?: boolean;
  move: ReactNode;
  tags: ReactNode | ((shortcut: string | undefined) => ReactNode);
  copy: ReactNode | ((shortcut: string | undefined) => ReactNode);
  exportShare: ReactNode;
  /** Optional top notice (e.g. out-of-window hydration loading/retry) rendered only when present. */
  statusNotice?: ReactNode;
}

type TaskMenuDialog =
  | { kind: 'custom-snooze' }
  | { kind: 'manage' }
  | { kind: 'migration'; deviceId?: string }
  | { kind: 'browse-project' }
  | { kind: 'runtime-plugins' }
  | { kind: 'project-settings' }
  | SharedTaskExitTarget;

/** One menu order for the header, text rows and cards. Keep row-specific action handlers. */
export function SessionTaskMenu(props: Props) {
  const [dialog, setDialog] = useState<TaskMenuDialog | null>(null);
  // Do not mount sharing controls for every idle sidebar row.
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
  sideOffset = 4,
  returnFocus,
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
  move,
  tags,
  copy,
  exportShare,
  statusNotice,
  dialog,
  setDialog,
}: Props & {
  dialog: TaskMenuDialog | null;
  setDialog: (dialog: TaskMenuDialog | null) => void;
}) {
  const { t } = useTranslation();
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
    if (!open || guest || session.status !== 'active') return;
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
        /* Management retains its existing retry and upgrade UI. */
      }
    };
    void load();
    return () => {
      disposed = true;
    };
  }, [
    open,
    guest,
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
      });
    else setDialog({ kind: 'manage' });
  };
  const dismissDialog = () => {
    setDialog(null);
    // Restore the row after the confirmation's focus scope has unmounted.
    requestAnimationFrame(returnFocus);
  };
  const archived = session.status === 'archived';
  const empty = isEmptyDraftSession(session);
  const pinned = session.pinnedAt != null;
  const pluginPage = session.source === 'plugin-page';
  const ownerActionsBlocked = writeBlocked || guest;
  const canSnooze =
    snoozeAction && !archived && (!ownerActionsBlocked || (allowSnoozeWhenWriteBlocked && !guest));
  useEffect(() => {
    if (!canSnooze && dialog?.kind === 'custom-snooze') setDialog(null);
  }, [canSnooze, dialog, setDialog]);
  const showRuntimePlugins = !pluginPage && !session.deviceLinkDeviceId && (
    session.runtimePluginsSelected === true || readInstalledGhostsSnapshot().some(ghost =>
      declaredGhostControlPoints(ghost.manifest).some(isRuntimePluginPoint))
  );
  const pluginActions = !pluginPage && !guest && !session.deviceLinkDeviceId ? readPluginUiEntries('session.menu') : [];
  // Pinned, flat and inbox rows sit outside their project group. Same gate as the composer entry.
  const taskProjectInfo = session.deviceLinkDeviceId
    ? remoteProjectInfo.get(session.deviceLinkDeviceId)
    : localProjectInfo;
  const showProjectSettings = session.workspaceKind === 'project' && !peer &&
    (taskProjectInfo?.settingsVersion ?? 0) >= 6;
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
    // Prevent Radix DropdownMenu onCloseAutoFocus from pulling focus back to the trigger button
    // after SessionRenameInput mounts and focuses (otherwise onBlur immediately exits rename).
    suppressCloseAutoFocusRef.current = true;
    onRename();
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
  const separator = <DropdownMenuSeparator />;
  return (
    <div
      className="contents"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
    >
      <DropdownMenuContent
        align="start"
        sideOffset={sideOffset}
        collisionPadding={TASK_MENU_COLLISION_PADDING}
        className="flex max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-32 flex-col"
        onClick={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          if (dialog || suppressCloseAutoFocusRef.current) {
            event.preventDefault();
            suppressCloseAutoFocusRef.current = false;
          }
        }}
      >
        {/* -mx-1 px-1 + overflow-x-hidden: 下拉面板有 p-1，里面的 DropdownMenuSeparator
            用 -mx-1 贴边；只写 overflow-y-auto 会被 CSS 推成 overflow-x:auto，触发 16px
            透明横向滚动条把末项下方撑出空隙，且截断滚动区内分隔线两端。 */}
        <div className="-mx-1 min-h-0 overflow-x-hidden overflow-y-auto px-1" data-task-menu-scroll>
          {statusNotice}
          {!guest && (
            <>
              {!empty && (!archived || pinned) &&
                item(pinned ? 'unpin' : 'pin', onPin, ownerActionsBlocked)}
              {canSnooze && (
                <SessionSnoozeSubmenu
                  session={session}
                  action={snoozeAction}
                  shortcut={effectiveShortcuts?.snooze}
                  onCustom={() => setDialog({ kind: 'custom-snooze' })}
                />
              )}
              {item('rename', handleRenameSelect, ownerActionsBlocked)}
              {/* 提醒归任务所在的那台设备发，device-link 任务（别人的任务）在这里设不了。 */}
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
              {typeof tags === 'function' ? tags(effectiveTagsShortcut) : tags}
              {showRuntimePlugins && <DropdownMenuItem className={MENU_ITEM_CLASS}
                disabled={ownerActionsBlocked} onSelect={() => setDialog({ kind: 'runtime-plugins' })}>
                {t('runtimePlugins.title')}
              </DropdownMenuItem>}
              {separator}
            </>
          )}
          {pluginPage && (
            <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={writeBlocked && !guest}
              onSelect={() => { clearSessionAttention(session.id, { intent: 'explicit' }); }}>
              {t('agentIsland.native.markRead')}
            </DropdownMenuItem>
          )}
          {typeof copy === 'function' ? copy(effectiveCopyShortcut) : copy}
          {session.status === 'active' &&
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
                  session={session}
                  disabled={ownerActionsBlocked}
                  localProjects={move}
                  onBrowseRemote={() => setDialog({ kind: 'browse-project' })}
                  onContinueElsewhere={
                    canContinueElsewhere(session)
                      ? (deviceId) => setDialog({ kind: 'migration', deviceId })
                      : undefined
                  }
                />
              )}
              {!pluginPage && !empty && canContinueElsewhere(session) && (
                <DropdownMenuItem
                  className={MENU_ITEM_CLASS}
                  disabled={ownerActionsBlocked}
                  onSelect={() => setDialog({ kind: 'migration' })}
                >
                  {t('taskMove.menuItem')}
                </DropdownMenuItem>
              )}
              {!pluginPage && exportShare}
              {(!archived || pluginPage) && !empty && (
                <>
                  {separator}
                  {item('openInNewWindow', onOpenInNewWindow, ownerActionsBlocked)}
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
            {archived
              ? item('unarchive', onUnarchive, ownerActionsBlocked && !allowUnarchiveWhenWriteBlocked)
              : !empty && item('archived', onArchive, ownerActionsBlocked && !(allowArchiveWhenWriteBlocked && !guest))}
            {item('delete', onDelete, ownerActionsBlocked)}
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
            await moveRemoteTaskProject(session, target.path);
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
