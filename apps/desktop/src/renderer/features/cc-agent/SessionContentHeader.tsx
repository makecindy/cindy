import { readBindingActionState } from './lib/sessionBindingAction';
import { SessionProjectMenuButton } from './sidebar/SessionProjectMenuButton';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { SessionDeviceIndicator } from './SessionDeviceIndicator';
import { SessionTaskMenu } from './sidebar/SessionTaskMenu';
import { PluginUiSlot } from '@/cindy-brain/PluginUiContributions';
/**
 * SessionContentHeader — 会话视图注入 ContentHeader 的中部内容
 * ---------------------------------------------------------------------------
 * Codex 风格布局后，右侧内容区顶栏（ContentHeader Shell）中部由路由视图注入。
 * 本组件即 cc-agent 会话视图注入的内容：
 *   - 会话标题（截断显示，双击进入行内重命名 —— 与 SessionItem 同交互）；置顶只体现在侧栏排序，
 *     标题栏不再画 Pin 指示
 *   - ··· 菜单：与 SessionItem 右键菜单同一套条目、变体与分组顺序（标准 /
 *     Draft / Archived 三分支），含「移动到项目」子菜单与「导出会话…」入口
 *
 * 动作实现说明：
 *   - rename / pin / move 与 CCAgentSidebarUpper 的对应 handler 同款乐观更新 +
 *     失败回滚。pin 不调用 sidebar 的 filter.promotePin、move 不做目标项目
 *     节点的自动展开（两者都是 CCAgentSidebarUpper 实例内 state，header 拿
 *     不到）—— 排序 / 展开走各自的兜底行为，差异可接受。
 *   - archive / delete / unarchive 的执行序列走 useSessionLifecycleActions
 *     （与 CCAgentSidebarUpper 共用同一实现），本组件只保留前置检查与确认
 *     弹窗。操作的恒为"当前打开的会话"，activeSessionId 传 session.id。
 *
 * 拖拽区：本组件渲染在 drag region 内，默认继承窗口拖拽；只有真正需要点击 /
 * 输入的控件挖 no-drag 洞，避免标题和 git 信息整块变成不可拖区域。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { shouldKeepCompletedTaskActive } from './lib/taskInboxCompletion';
import {
  getSessionDisplayTitle,
  isEmptyDraftSession,
  toStoredSessionTitle,
} from './lib/sessionDisplayTitle';
import {
  getVisibleSidebarSessionIds,
  pickSessionIdAfterRemoval,
} from './lib/sessionRemovalNavigation';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { GitContextBadge } from './GitContextBadge';
import { OrcaRemoteLeadBadge } from './OrcaRemoteLeadBadge';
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
import type { SessionMoveTarget } from './sidebar/sessionMoveTarget';
import { SessionShareExportDialog } from './sidebar/SessionShareExportDialog';
import { remoteProjectsStore, useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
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
import { useInboxWorkingTask } from './sidebar/useInboxWorkingTask';

const log = createLogger('SessionContentHeader');

/**
 * 注册器组件：由路由直挂的 CCAgentSessionView 条件渲染（仅当该实例"拥有"
 * 当前路由时），把 SessionContentHeader 注进 ContentHeader 槽位。
 *
 * 为什么用条件挂载组件而不是在 CCAgentSessionView 里直接调 hook：
 * CCAgentSessionView 会被多处内嵌复用（workdir-browse 的 chat rail、Orca
 * worker 面板都会再挂一个实例）。如果 hook 无条件跑，内嵌实例会用 null /
 * 自己的 session 把路由主实例注册的内容覆盖掉。条件渲染本组件 = 条件执行
 * 注册，卸载时槽位自动清空。
 */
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
  // 显示数据优先取 sessionsStore 的最新快照：本组件的 rename / pin 走
  // patchLocal 乐观更新,store 立即反映;而 prop 来自 CCAgentSessionView 的
  // `serverSession ?? sessionFromList`,其中 serverSession 不订阅 renderer
  // 发起的 update(main 的 sessions:update 不广播 sessions:patched),改名后
  // 会停留在旧值(Codex review P2)。prop 兜底覆盖 archived 等不在
  // active 桶里的会话。
  const session = routeSessionById.get(sessionProp.id) ?? sessionProp;
  const sharedGuest = isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  const { runningSessionIds } = useSessionRunningStatus(session.id);
  // worktree 归属取 store 镜像（与 main 的 worktreeStore 同源）：回收后仍留历史路径、
  // 或存量半移动行的会话，不能靠 cwd 猜归属。
  const { confirm: confirmDialog, confirmThree } = useConfirmDialog();
  const confirmTaskArchive = useConfirmTaskArchive();
  const { runSessionAction, unarchiveSession, queueOfflineArchive } = useSessionLifecycleActions();
  const { mode: taskListMode } = useTaskListMode();
  const markSessionsRead = useMarkSessionsRead();

  const isPinned = session.pinnedAt != null;
  const isArchived = session.status === 'archived';
  // Draft 判定与 SessionItem 同口径:标题仍是默认哨兵且无消息。
  const isEmpty = isEmptyDraftSession(session);
  const remoteWritesBlocked =
    readOnly || sharedGuest || remoteSessionUnavailable || isRemoteSessionWriteBlocked(session);
  const offlineInboxIntent = useOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
  const canOfflineInboxQueue =
    taskListMode === 'inbox' &&
    !readOnly &&
    !sharedGuest &&
    Boolean(session.deviceLinkDeviceId) &&
    !isSharedTaskPeer(session.deviceLinkDeviceId ?? '') &&
    isRemoteSessionWriteBlocked(session);
  // Explicit archive of an offline computer's task is queued and replayed on reconnect.
  const canQueueOfflineArchive = !readOnly && !sharedGuest && canQueueOfflineSessionArchive(session);
  const canUndoOfflineComplete =
    isArchived && canQueueOfflineArchive && isOfflineArchiveIntent(offlineInboxIntent);
  // 「移动到项目」/「导出会话…」可见性与 SessionItem 同条件。
  const canMoveToProject =
    !isEmpty && !session.remoteHostId && !session.deviceLinkDeviceId && !isArchived;
  // Orca lead 可导出(整个协同随包);Worker 会话流不走此 header 菜单,双保险仍排除。
  const canExportShare =
    !isEmpty &&
    !session.remoteHostId &&
    session.orcaRole !== 'worker' &&
    !session.deviceLinkDeviceId;
  const projectOptions = useProjectPickerOptions();
  // heartbeat schedule 绑定标识,与 SessionItem 同源数据;删除/过期后自动消失。
  const boundSchedules = useSessionBoundSchedules(session.id, session.deviceLinkDeviceId);
  const isInboxWorking = useInboxWorkingTask(session, taskListMode === 'inbox', runningSessionIds.has(session.id));
  const displayTitle =
    getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t)?.trim() ||
    t('ccAgent.sessionHeader.untitled');
  /* ---- 行内重命名（与 SessionItem 同交互：双击进入，Enter 提交 / Esc 取消 / Blur 提交，
          输入框本体 + Magic AI 改名按钮统一在 SessionRenameInput） ---- */
  const [isEditing, setIsEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const [tagEditorOpen, setTagEditorOpen] = useState(false);
  const [snoozePickerOpen, setSnoozePickerOpen] = useState(false);
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const snoozeAction = useSessionSnooze(session);
  useEffect(() => {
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
  const [editValue, setEditValue] = useState(displayTitle);
  // Enter 提交后 input 卸载又触发 onBlur 的二次提交，用 ref 拦掉。
  const committedRef = useRef(false);

  const showRemoteWriteBlockedToast = useCallback(() => {
    toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
  }, [t]);

  const startEdit = useCallback(() => {
    if (remoteWritesBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    // 预填用 displayTitle,不是原始 session.title —— 后者在未起名的会话上是英文
    // 哨兵,会把 "New Maker" 填进重命名输入框。commitTitle 的 `unchanged` 判据同步
    // 把 displayTitle 也算作「没改」,否则原样回车会把兜底文案写进库冲掉哨兵。
    setEditValue(displayTitle);
    committedRef.current = false;
    setIsEditing(true);
  }, [displayTitle, remoteWritesBlocked, showRemoteWriteBlockedToast]);

  // 标题文字是 no-drag(否则 onDoubleClick 收不到,见 span 处注释),
  // 拖窗习惯由手动拖拽补回:按住标题移动超过死区即拖动窗口。
  const titleManualDrag = useManualWindowDrag();

  // raw 由 SessionRenameInput 传入:输入框当前文本(Magic 生成的标题也先填入输入框,用户 Enter 确认后才走到这里)。
  const commitTitle = useCallback(
    async (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmed = raw.trim();
      setIsEditing(false);
      // 「没改」= 与原始标题相同,**或**与预填的显示标题相同。后者不可省:未起名的
      // 会话预填的是本地化兜底文案(「未命名任务」),它不等于库里的英文哨兵 —— 只比
      // session.title 的话,用户双击后原样回车就会把兜底文案写进库、把哨兵冲掉,
      // 自动起名从此永久跳过这个会话(标题永远停在「未命名任务」)。
      const unchanged = !trimmed || trimmed === session.title || trimmed === displayTitle;
      if (remoteWritesBlocked) {
        if (!unchanged) showRemoteWriteBlockedToast();
        return;
      }
      if (unchanged) return;
      // 预填是**显示标题**(legacy automation 会话已剥掉 `[Schedule] ` 前缀),落库前还原,
      // 否则 isAutomationGeneratedSession 认不出它、会话从 automation 分组消失
      // (PR #1031 review P1)。
      const stored = toStoredSessionTitle(session, trimmed);
      const oldTitle = session.title;
      patchLocal(session.id, { title: stored });
      try {
        // 远程会话:patch-meta 经隧道写被控端 → 广播 sessions:patched → applyPatch 更新远程分片
        // (纯镜像,无需重拉);本机会话 patchLocal 已乐观反映。
        await sessionService.patchMeta(session.id, { title: stored });
      } catch (err) {
        log.error('[session rename]', err);
        toast.error(t('ccAgent.sidebar.renameFailed'));
        patchLocal(session.id, { title: oldTitle });
      }
    },
    [
      displayTitle,
      remoteWritesBlocked,
      session.id,
      session.title,
      patchLocal,
      showRemoteWriteBlockedToast,
      t,
    ],
  );

  /* ---- Pin / Unpin ---- */
  const handleTogglePin = useCallback(async () => {
    if (remoteWritesBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    const oldPinnedAt = session.pinnedAt;
    const newPinnedAt = isPinned ? null : new Date().toISOString();
    patchLocal(session.id, { pinnedAt: newPinnedAt });
    try {
      // 远程会话:patch-meta → 广播 sessions:patched → applyPatch 更新远程分片(纯镜像)。
      await sessionService.patchMeta(session.id, { pinnedAt: newPinnedAt });
    } catch (err) {
      log.error('[session pin]', err);
      toast.error(t('ccAgent.sidebar.pinFailed'));
      patchLocal(session.id, { pinnedAt: oldPinnedAt });
    }
  }, [
    isPinned,
    patchLocal,
    remoteWritesBlocked,
    session.id,
    session.pinnedAt,
    showRemoteWriteBlockedToast,
    t,
  ]);

  /* ---- 复制任务链接(cindy://session/<id> 深链,与 SessionItem 同语义;
          远程会话把归属设备冻进 ?device=) ---- */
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
    if (remoteWritesBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    void window.electronAPI.maker.openSessionInNewWindow(session.id, session.deviceLinkDeviceId);
  }, [remoteWritesBlocked, session.deviceLinkDeviceId, session.id, showRemoteWriteBlockedToast]);

  /* ---- 移动到项目 / 对话 ----
   * 与 CCAgentSidebarUpper.handleMoveSession 同款守卫(远程不支持 / 被 IM 接管中拦截)与
   * 乐观更新 + 失败回滚;不含 sidebar 的目标项目节点自动展开(collapse 是
   * CCAgentSidebarUpper 实例内 state,header 拿不到)。运行中的任务(含 Orca lead 的
   * 任一 worker 在跑)先问「这一轮结束后再移 / 立即停止并移走」,再按选择移动
   * (runningTaskMove.ts)。 */
  // Pin the task when the dialog opens: switching tasks must not retarget a pending creation.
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
      if (target.kind === 'browseProject') {
        try {
          const result = await window.electronAPI.showOpenDirectoryDialog();
          if (result.canceled || !result.path) return;
          targetWorkingDir = result.path;
        } catch (err) {
          log.warn('[session move to project] directory picker failed', err);
          toast.error(t('ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
          return;
        }
      }

      const oldPatch = {
        workingDir: session.workingDir,
        projectDir: session.projectDir,
        workspaceKind: session.workspaceKind,
      };
      if (target.kind !== 'dialogue' && !targetWorkingDir) return;
      const request = target.kind === 'dialogue'
        ? { workspaceKind: 'dialogue' as const }
        : { workspaceKind: 'project' as const, workingDir: targetWorkingDir };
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
        // 归属守卫在主进程唯一权威地拒绝跨根移动(在关 runtime / 写库 / 转录迁移之前,
        // 不留部分写入);被它拒绝时给产品既定的「暂不支持移出 worktree」说明,其它失败
        // 照旧用通用报错文案。
        const feedback = sessionMoveFailureFeedback(target.kind, err);
        if (feedback.level === 'warning') toast.warning(t(feedback.key));
        else toast.error(t(feedback.key));
      };

      // The Worker list is read now, not from a subscription that may still be loading.
      const members = await taskMoveMembers(session);
      if (isTaskTurnRunning(members)) {
        const name = taskMoveTargetName(t, targetWorkingDir, projectOptions);
        const choice = await askRunningTaskMove(confirmThree, t, name);
        if (!choice) return;
        moveTaskAfterTurn({
          sessionId: session.id,
          memberIds: members,
          choice,
          name,
          t,
          move,
          onFailed: reportFailure,
        });
        return;
      }

      patchLocal(session.id, { workspaceKind: request.workspaceKind, projectDir: targetWorkingDir ?? null });
      try {
        await move();
      } catch (err) {
        patchLocal(session.id, oldPatch);
        reportFailure(err);
      }
    },
    [confirmThree, patchLocal, projectOptions, session, t],
  );

  /* ---- 导出会话(.cshare)---- 弹窗仅打开时挂载,与 SessionItem 同款。 */
  const [shareExportOpen, setShareExportOpen] = useState(false);
  /* ---- Archive / Delete / Unarchive ----
   * 执行序列共用 useSessionLifecycleActions（与 CCAgentSidebarUpper 同一实现）；
   * 本组件只保留前置检查与确认弹窗。header 操作的恒为当前打开的会话，
   * activeSessionId 传 session.id —— archive 后跳 /cc-agent/new、delete 后
   * 优先跳到侧边栏相邻会话，没有相邻项才回新建页。 */
  const handleArchive = useCallback(async (action: 'archive' | 'complete' = 'archive') => {
    if (remoteWritesBlocked && action === 'archive' && canQueueOfflineArchive) {
      await queueOfflineArchive(session, session.id);
      return;
    }
    if (remoteWritesBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    // 执行中 / 被 IM 接管中不允许归档 —— 与 sidebar 的 handleActionClick 同规则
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
      if (read) {
        toast.info(t('shortcuts.toast.taskMarkedDone'));
      }
      return;
    }
    await runSessionAction(session.id, 'archive', {
      activeSessionId: session.id,
      prepareArchive: async (isCurrent) => {
        // 接管拦截与自动化绑定查询互不依赖，并行重叠等待，并保持 worktree 预检严格在最后。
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
        // **worktree 预检必须是最后一个前置条件**(codex review):原来这里用 Promise.all
        // 一起等,dirty 先返回 clean、接管查询还在飞的那段时间就是 clean 结论的失效窗口。
        // 改成接管结算之后再 resolve —— clean 一律重查(见 worktreeRemovalWarning),
        // 拿到的是此刻的结论;菜单打开时的 prefetch 仍然热了 git cache。
        // 远程列表已经乐观换桶；预检与确认期间保留当前详情，取消时恢复行。
        const preflight = await resolveWorktreeRemovalPreflight(session.id, session.deviceLinkDeviceId);
        if (!isCurrent()) return false;
        // 归档不弹确认框 —— 可逆操作(菜单里就有「恢复」),与 sidebar 同口径。
        // 免确认的判据是「**确认**干净」:worktree 脏、或预检失败拿不到结论('unknown')
        // 都要确认 —— 归档会顺带回收 worktree,不能静默带走改动(greptile review)。
        // 'unknown' 只弹普通归档确认,不摆 dirty 警告文案(那会谎称有未提交改动)。
        return preflight === 'clean' && boundSchedules.length === 0
          ? true
          : confirmTaskArchive(preflight, boundSchedules);
      },
    });
  }, [
    canQueueOfflineArchive,
    confirmTaskArchive,
    markSessionsRead,
    queueOfflineArchive,
    remoteWritesBlocked,
    runSessionAction,
    runningSessionIds,
    session,
    showRemoteWriteBlockedToast,
    t,
  ]);

  const handleUnarchive = useCallback(async () => {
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
    remoteWritesBlocked,
    session.deviceLinkDeviceId,
    session.id,
    showRemoteWriteBlockedToast,
    t,
    unarchiveSession,
  ]);

  const handleDelete = useCallback(async () => {
    if (remoteWritesBlocked) {
      showRemoteWriteBlockedToast();
      return;
    }
    const warningKey = deleteWorktreeWarningKey(
      await resolveWorktreeRemovalPreflight(session.id, session.deviceLinkDeviceId),
    );
    const ok = await confirmDialog({
      title: t('ccAgent.sidebar.confirmDelete.title'),
      description:
        t('ccAgent.sidebar.confirmDelete.description') +
        (warningKey ? ' ' + t(warningKey) : ''),
      confirmText: t('ccAgent.sidebar.confirmDelete.confirm'),
      cancelText: t('ccAgent.sidebar.confirmDelete.cancel'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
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
      deleteRedirectRoute,
      deleteTarget: session.sideChatPromoted ? 'task' : session.source === 'side-chat' ? 'side-chat' : undefined,
    });
  }, [
    confirmDialog,
    remoteWritesBlocked,
    routeSessionById,
    runSessionAction,
    session.id,
    session.sideChatPromoted,
    session.source,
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
          if (remoteWritesBlocked) {
            showRemoteWriteBlockedToast();
          } else {
            setTagEditorOpen(true);
          }
          return true;
        case 'snooze-task':
          if (sharedGuest || isArchived || isInboxWorking) return false;
          if (remoteWritesBlocked && !canOfflineInboxQueue) {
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
    // 主侧栏没有当前任务的收件箱分类时（筛选或副窗），由顶栏按实时状态处理。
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
      {/* 自动化标识与侧栏任务行同一套组件与点击行为：已绑定自动化 → 绑定徽章（本机定位自动化页，
          远程打开那台电脑的「设备设置 · 自动化」）；自动化生成的任务 → 查看自动化按钮。 */}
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
      {/* Agent 在另一台电脑运行时，标题不再加标识(2026-11-17 用户要求)：侧栏任务图标的波纹与悬停说明已标明运行电脑。 */}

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
              // 标记已提交再退出编辑：input 卸载会触发 onBlur → commitTitle,
              // 不拦住的话 Esc"取消"反而会把改了一半的标题保存掉(Codex review P2)。
              committedRef.current = true;
              setIsEditing(false);
            }}
            containerClassName="w-72 max-w-[40vw]"
            inputClassName="h-7 text-sm font-medium text-foreground"
          />
        </div>
      ) : (
        // 标题文字必须挖 no-drag 洞:留在 drag region 里的话全部鼠标事件都被
        // 原生拖拽吞掉(连 mousedown 都收不到),onDoubleClick 永远触发不了。
        // 拖窗习惯由 useManualWindowDrag 手动补回:按住标题移动照样拖窗,
        // 双击(死区内)不动窗、正常进入改名。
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
        // 菜单打开就把归档/删除的 dirty 预检发出去:用户从展开菜单到点条目至少
        // 一次反应时间,足够这次 git status 跑完,点下去时命中缓存、零等待。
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

      {/* session-git-pr-context:当前分支 + 关联 PR 徽标(项目任务与对话一致;非 git 目录且无 PR 时自动隐藏) */}
      <GitContextBadge session={session} />

      {tagEditorOpen && <TaskTagEditor session={session} onClose={() => setTagEditorOpen(false)} />}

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

      {/* 导出 .cshare 弹窗:仅打开时挂载,与 SessionItem 同款。 */}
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
