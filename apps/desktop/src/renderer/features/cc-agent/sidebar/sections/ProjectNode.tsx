/**
 * ProjectNode — 单个 Project 节点（Header + 受控折叠的子 sessions）
 * ---------------------------------------------------------------------------
 * Project 节点视觉规格：
 *   - Project Header：高 28 / 圆角 6 / padding [0, 8] / gap 6
 *     · chevron-right (折叠) / chevron-down (展开)，14×14 #737373
 *     · displayName Inter 14 / 500 #262626 (Light) / #f5f5f5 (Dark)
 *     · 整行 hover 高亮 sidebar-item-hover
 *   - Project Sessions：padding [2, 0, 0, 0] / gap 2 vertical
 *     折叠时不渲染该容器
 *
 * 交互：
 *   - 点击 Header → onToggle(workingDir)
 *   - 键盘可达：role=button, tabIndex=0, Enter/Space 触发 toggle
 *   - aria-expanded 反映 !isCollapsed
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  ChevronDown,
  ChevronRight,
  EllipsisVertical,
  Folder,
  FolderOpen,
  Link2,
  PanelLeft,
  Search,
  Settings,
  SquarePen,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { buildProjectDeepLink } from '@/lib/deepLink';
import { createLogger } from '@/lib/logger';
import { useProjectLocated } from '@/state/pendingProjectFocus';
import { SectionCollapse } from '../SectionCollapse';
import { SessionEntryList } from '../SessionEntryList';
import type { SessionClickHandler } from '../SessionItem';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';
import type {
  AutomationScheduleAction,
  AutomationScheduleSessionInfo,
  AutomationSessionGroup,
} from '../../lib/automationSidebarGrouping';
import { getProjectSessionCollapseLimit } from '../../lib/sidebarCollapseConfig';
import type { SessionLampAggregate } from '../../lib/sessionLampAggregation';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { SessionMoveTarget } from '../sessionMoveTarget';
import type { FilterStatus } from '../../hooks/useSidebarFilter';
import { HideProjectMenuItem } from '../HideProjectMenuItem';
import { MENU_ITEM_CLASS } from '../menuStyles';
import { RemoteProjectIcon } from '../RemoteProjectIcon';
import { SidebarRightStatusIndicator } from '../SidebarRightStatusIndicator';
import { isDeviceLinkWriteBlocked } from '../../lib/remoteSessionWriteGuard';
import { projectBulkArchiveActionForStatus } from '../../lib/projectBulkArchiveAction';
import { getRemoteProjectMachineIdentity } from '../../lib/remoteProjectIdentity';
import type { CollapsedProjectAttentionTone } from '../projectCollapsedAttention';
import {
  HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED,
  resolveProjectIcon,
  resolveProjectNotificationsMuted,
} from '@cindy/maker-shared/project-alias-sync';
import { useSidebarHierarchy } from '@/hooks/useSidebarHierarchy';
import { toggleProjectNotificationsMuted, useProjectInfo } from '../../hooks/useProjectInfo';
import { ProjectIcon, useAutomaticProjectIcon } from '../ProjectIcon';
import { projectHostKey } from '../ProjectSettingsDialog';

const log = createLogger('ProjectNode');
const PROJECT_MENU_ICON_CLASS = 'size-4 shrink-0 text-muted-foreground';

export interface ProjectNodeProps {
  project: ProjectNodeData;
  /** Optional visible subset; project-level actions still receive the full project. */
  displaySessions?: ProjectNodeData['sessions'];
  /** 收件箱模式下置顶项目内的任务沿用收件箱显示规则。 */
  inboxMode?: boolean;
  /** 隐藏收件箱行上的稍后处理和完成按钮（用于置顶区）。 */
  hideInboxActions?: boolean;
  /** 置顶栏列表模式可让展开后的会话使用满宽列表行；普通项目默认仍是紧凑文字行。 */
  sessionVariant?: 'text' | 'list';
  /** 当前会话状态筛选，决定项目菜单是批量归档还是批量恢复。 */
  statusFilter: FilterStatus;
  isCollapsed: boolean;
  /** 折叠时汇总子任务的红/绿状态点，放在行右侧状态槽(与会话行同一位置);展开态由子任务行各自展示。 */
  collapsedAttentionTone?: CollapsedProjectAttentionTone | null;
  /** 父级 Projects 段整体收起时,也要让项目内「显示全部」在动画后复位。 */
  parentSectionCollapsed: boolean;
  activeSessionId?: string;
  runningSessionIds: ReadonlySet<string>;
  /** /ctr 接管中的 sessionIds — SessionItem 用来切换左侧 icon */
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  /** Sidebar 内容过滤态或时间升序排序下强制展示全部 session entry。 */
  disableSessionCollapse: boolean;
  /**
   * 隐藏标题右侧的远程机器标注(设备名 / SSH endpoint)。
   * 「按设备分组」开启时列表已经按设备切段、段头写着设备名,行内再标一遍是重复
   * (2026-08-12 用户裁决)。远程图标仍保留——它表达「这是远程项目 + 连接状态」,
   * 不重复归属信息。置顶区不受分组影响,照常显示。
   */
  hideRemoteMachineLabel?: boolean;
  /**
   * 项目行运行灯:仅收起时文件夹图标呼吸橙,展开后由子任务提示运行状态。
   * 未读仍走右侧状态槽;待回复蓝点由 lamp 补齐,不在标题旁重复显示。
   * 聚合集合由父层按实际渲染的会话提供。
   */
  lamp?: SessionLampAggregate;
  /** 透传给项目内 SessionEntryList 的折叠豁免追加集合(语义见其 prop 注释)。 */
  foldExemptSessionIds?: ReadonlySet<string>;
  onToggle: (projectKey: string) => void;
  onSettings: (project: ProjectNodeData) => void;
  onRenameProject: (project: ProjectNodeData, alias: string) => Promise<void>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive') => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  /** delayed-create:在该 project 的 workingDir 下进 transient draft route。 */
  onCreateInProject: (project: ProjectNodeData) => void;
  /** 用当前 project 锁定全局对话搜索入口。 */
  onOpenConversationSearch: (project: ProjectNodeData) => void;
  /** 在系统文件管理器中打开该 project 的 workingDir。 */
  onOpenInExplorer: (workingDir: string) => void;
  /** 进入 workdir 文件浏览模式 (vscode-style file tree + body viewer)。
   *  父层负责挑出该 project 下「最近活跃且非 archived」的 session 并 navigate
   *  到 /cc-agent/files/:sessionId。 */
  onBrowseFiles: (project: ProjectNodeData) => void;
  /** 右键菜单 → 归档该 project 下所有非执行中的 session（带二次确认）。 */
  onArchiveAll: (project: ProjectNodeData) => void;
}

export const ProjectNode = memo(function ProjectNode({
  project,
  displaySessions,
  inboxMode = false,
  hideInboxActions = false,
  sessionVariant = 'text',
  statusFilter,
  isCollapsed,
  collapsedAttentionTone = null,
  parentSectionCollapsed,
  activeSessionId,
  runningSessionIds,
  attachedSessionIds,
  notifications,
  scheduleSessionIndex,
  selectedSessionIds,
  disableSessionCollapse,
  hideRemoteMachineLabel = false,
  lamp,
  foldExemptSessionIds,
  onToggle,
  onSettings,
  onRenameProject,
  onSessionClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions,
  onScheduleAction,
  onCreateInProject,
  onOpenConversationSearch,
  onOpenInExplorer,
  onBrowseFiles,
  onArchiveAll,
}: ProjectNodeProps) {
  return (
    // 两个 data 属性各自服务不同消费者:
    //   - data-project-working-dir : Sortable drop-target 识别 (历史: ProjectsSection 手写拖拽热区,
    //                                现已被 SortableList 接管,但保留供深度链接/测试 hook)
    //   - data-project-workingdir  : CCAgentSidebarUpper 深度链接 scrollIntoView
    // 名字差一个连字符是历史遗留,保留两个比贸然统一更稳。
    <div
      data-project-working-dir={project.projectKey}
      data-project-workingdir={project.projectKey}
      className={cn('relative flex flex-col w-full select-none')}
    >
      <ProjectHeader
        project={project}
        statusFilter={statusFilter}
        isCollapsed={isCollapsed}
        collapsedAttentionTone={collapsedAttentionTone}
        hideRemoteMachineLabel={hideRemoteMachineLabel}
        lamp={lamp}
        sessionVariant={sessionVariant}
        onToggle={onToggle}
        onSettings={onSettings}
        onRenameProject={onRenameProject}
        onCreateInProject={onCreateInProject}
        onOpenConversationSearch={onOpenConversationSearch}
        onOpenInExplorer={onOpenInExplorer}
        onBrowseFiles={onBrowseFiles}
        onArchiveAll={onArchiveAll}
      />

      {/* Project Sessions
          展开/收起走 SectionCollapse 高度动画；「显示全部」在收起动画结束后复位。
          data-no-drag: 拦截 SortableList 默认 filter,阻止"鼠标落在子 session 上按下"
          被父层 ProjectsSection SortableList 当成"拖动整个 ProjectNode"的起点。
          SessionItem 的 root 是 role="button" 而非 <button> 标签,默认 filter 拦不下来。 */}
      <SectionCollapse collapsed={isCollapsed} data-no-drag>
        {/* 组间留白由外层树的 4px gap 承担，组内任务保持 2px 间隔。 */}
        <div data-sidebar-project-children className="flex flex-col gap-0.5 pt-0.5">
          <SessionEntryList
            sessions={displaySessions ?? project.sessions}
            inboxMode={inboxMode}
            hideInboxActions={hideInboxActions}
            activeSessionId={activeSessionId}
            runningSessionIds={runningSessionIds}
            attachedSessionIds={attachedSessionIds}
            notifications={notifications}
            scheduleSessionIndex={scheduleSessionIndex}
            selectedSessionIds={selectedSessionIds}
            collapsible
            collapseLimit={getProjectSessionCollapseLimit()}
            disableCollapse={disableSessionCollapse}
            foldExemptSessionIds={foldExemptSessionIds}
            sectionCollapsed={isCollapsed || parentSectionCollapsed}
            hideRemoteIcon={hideRemoteMachineLabel}
            onSessionClick={onSessionClick}
            onAction={onAction}
            onRename={onRename}
            onTogglePin={onTogglePin}
            onMoveSession={onMoveSession}
            projectOptions={projectOptions}
            onScheduleAction={onScheduleAction}
            sessionVariant={sessionVariant}
          />
        </div>
      </SectionCollapse>
    </div>
  );
});

type ProjectHeaderProps = Pick<
  ProjectNodeProps,
  | 'project'
  | 'statusFilter'
  | 'isCollapsed'
  | 'collapsedAttentionTone'
  | 'hideRemoteMachineLabel'
  | 'lamp'
  | 'sessionVariant'
  | 'onToggle'
  | 'onSettings'
  | 'onRenameProject'
  | 'onCreateInProject'
  | 'onOpenConversationSearch'
  | 'onOpenInExplorer'
  | 'onBrowseFiles'
  | 'onArchiveAll'
>;

const ProjectHeader = memo(function ProjectHeader({
  lamp,
  project,
  statusFilter,
  isCollapsed,
  collapsedAttentionTone = null,
  hideRemoteMachineLabel = false,
  sessionVariant = 'text',
  onToggle,
  onSettings,
  onRenameProject,
  onCreateInProject,
  onOpenConversationSearch,
  onOpenInExplorer,
  onBrowseFiles,
  onArchiveAll,
}: ProjectHeaderProps) {
  const FolderIcon = isCollapsed ? Folder : FolderOpen;
  const { t } = useTranslation();
  const located = useProjectLocated(project.projectKey);
  // remote 项目复用本地专属入口（在文件管理器打开 / 复制深链 / 同步 Codex）会按本机
  // 路径误操作或丢失 host 身份，故这些入口对 remote 一律隐藏；host-aware 版本后续单独迭代。
  const isRemote = project.scope === 'remote';
  // device-link 远程项目(被控设备的项目):与 SSH remote 一样隐藏本机 FS 入口,
  // 但徽标用设备 icon 而非 SSH 的 Globe,tooltip 显示设备名。
  const isDeviceLink = project.deviceLinkDeviceId != null;
  const remoteIdentity = getRemoteProjectMachineIdentity(project);
  const projectWritesBlocked = isDeviceLinkWriteBlocked(project);
  const { enabled: strongerHierarchy } = useSidebarHierarchy();
  const projectInfo = useProjectInfo(project.deviceLinkDeviceId ?? null);
  const hostKey = projectHostKey(project);
  const projectMuted = resolveProjectNotificationsMuted(projectInfo, hostKey);
  const savedProjectIcon = strongerHierarchy ? resolveProjectIcon(projectInfo, hostKey) : null;
  const automaticProjectIcon = useAutomaticProjectIcon(
    hostKey,
    project.deviceLinkDeviceId,
    strongerHierarchy &&
      savedProjectIcon === null &&
      (projectInfo?.settingsVersion ?? 0) >= 4 &&
      Boolean(hostKey),
  );
  const showResolvedProjectIcon =
    strongerHierarchy &&
    Boolean(
      savedProjectIcon !== null ||
        (!automaticProjectIcon.result?.candidate && automaticProjectIcon.result?.image),
    );
  const Chevron = isCollapsed ? ChevronRight : ChevronDown;
  // 红绿汇总保留既有判据;收起文件夹还需承接机器展开后下放的待回复提示。
  // 免打扰项目（方案 B）不亮完成绿点，错误红点与等待回复照常保留。
  const collapsedStatusTone =
    collapsedAttentionTone === 'error'
      ? 'error'
      : lamp?.dotTone === 'awaiting'
        ? 'awaiting'
        : projectMuted && collapsedAttentionTone === 'done'
          ? null
          : collapsedAttentionTone;
  // 右键菜单：参照 ChatImageView 的 controlled DropdownMenu + 隐形定位 trigger 模式，
  // 鼠标点击位置即菜单出现位置。
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [isEditingName, setIsEditingName] = useState(false);
  const [editValue, setEditValue] = useState(project.displayName);
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);

  const beginRename = useCallback(() => {
    setMenuPos(null);
    setEditValue(project.displayName);
    committedRef.current = false;
    setIsEditingName(true);
  }, [project.displayName]);

  const commitRename = useCallback(async () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = editValue.trim();
    setIsEditingName(false);
    if (trimmed !== project.displayName) {
      try {
        await onRenameProject(project, trimmed);
      } catch {
        committedRef.current = false;
      }
    }
  }, [editValue, onRenameProject, project]);

  useEffect(() => {
    if (isEditingName && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditingName]);

  const handleCreateInProject = useCallback(() => {
    if (projectWritesBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onCreateInProject(project);
  }, [onCreateInProject, project, projectWritesBlocked, t]);

  return (
    <>
      {/* Project Header
          group 用于 hover 显示右侧 More / + New 图标按钮。
          data-project-workingdir 挂在外层 wrapper 上 — 深度链接 scrollIntoView
          需要据此 querySelector 定位该 project 节点。 */}
      <div
        data-project-header="true"
        role="button"
        tabIndex={0}
        aria-expanded={!isCollapsed}
        onClick={() => {
          if (!isEditingName) onToggle(project.projectKey);
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          beginRename();
        }}
        onKeyDown={(e) => {
          if (isEditingName) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle(project.projectKey);
          }
        }}
        onContextMenu={(e) => {
          if (isEditingName) {
            // 同 SessionItem:编辑态放行系统可编辑菜单,但拦下冒泡,避免与滚动
            // 容器的空白处整理菜单叠弹(2026-08-13 实机回归)。
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
        className={cn(
          // pl-3:树容器 pl-3(12) + 本行 pl-3(12) = 图标左缘 24px,与顶部四行图标
          // (容器 pl-3 + 行 px-3)、段标题(pl-6)同一左对齐线(2026-07 用户定稿)。
          // gap-2.5(10px)与顶部导航行同款 → 项目名与「新建/自动化」同一文字列;
          // font-normal:与顶部导航行同粗细(2026-07 用户定稿,原 font-medium 偏重)。
          // 文字色与文件夹图标同款 meta 灰(比会话标题的 foreground 淡一档,
          // 2026-07 用户定稿:项目行作分组容器退后半步,让会话行更突出)。
          // h-8 + rounded-full:hover 底与顶部导航行 / 会话行同款药丸形,三处
          // 高度、圆角、左右边界(同容器 w-full)完全一致(2026-07 用户定稿)。
          'group flex h-8 w-full items-center rounded-full',
          strongerHierarchy ? 'gap-1.5 pl-2' : 'gap-2.5 pl-3',
          sessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
          'text-sm font-normal text-[var(--sidebar-list-muted)]',
          // 整行点击 = toggle 折叠，常态用 pointer。即便支持手动拖拽排序也不显示
          // grab 光标——只有真正进入拖拽时（SortableList onStart 给 body 挂
          // .xdt-sorting → 全局 grabbing）才切到拖动光标，避免"hover 上去就像在拖动"。
          isEditingName ? 'cursor-text' : 'cursor-pointer',
          'transition-colors',
          !isEditingName && 'hover:bg-sidebar-item-hover',
          // 命令面板回车、项目链接定位到这里时亮一下悬停底色再淡出(见 markProjectLocated)。
          located && 'bg-sidebar-item-hover',
        )}
      >
        {strongerHierarchy && (
          <Chevron
            size={12}
            strokeWidth={2}
            aria-hidden="true"
            data-sidebar-tree-chevron="true"
            className="shrink-0 text-[var(--text-tertiary)]"
          />
        )}
        {/* 仅收起时汇总运行态,避免与展开的子任务同时呼吸(动画挂 wrapper)。
            加强层级下优先展示项目设置里配置/自动识别的项目图标，并由左侧常驻箭头承载折叠语义。 */}
        <span
          data-sidebar-project-icon={showResolvedProjectIcon ? 'custom' : 'folder'}
          className={cn(
            'inline-flex shrink-0 items-center justify-center',
            showResolvedProjectIcon
              ? 'relative size-4'
              : strongerHierarchy && 'w-4',
            !showResolvedProjectIcon &&
              (isCollapsed && lamp?.running
                ? 'text-[var(--status-bar-accent)] session-status-breathing'
                : 'text-[var(--sidebar-list-muted)]'),
          )}
        >
          {showResolvedProjectIcon ? (
            <>
              <ProjectIcon
                value={savedProjectIcon}
                projectKey={hostKey}
                projectName={project.displayName}
                deviceId={project.deviceLinkDeviceId}
                automaticEnabled={(projectInfo?.settingsVersion ?? 0) >= 4}
                size={16}
              />
              {isCollapsed && lamp?.running && (
                <span
                  data-project-icon-running="true"
                  aria-hidden="true"
                  className="project-icon-running-ring"
                />
              )}
            </>
          ) : (
            <FolderIcon size={15} strokeWidth={1.8} aria-hidden="true" />
          )}
        </span>
        {/* 名字 + remote identity 同组占据 flex-1。远程项目常态展示机器身份,
            避免相同 workingDir 的项目只能靠 hover 才能区分。 */}
        <div className={cn('flex min-w-0 flex-1 items-center gap-1.5', strongerHierarchy && 'ml-0.5')}>
          {isEditingName ? (
            <input
              ref={inputRef}
              value={editValue}
              aria-label={t('ccAgent.sidebar.projectAlias.inputLabel')}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void commitRename();
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setIsEditingName(false);
                }
              }}
              onClick={(e) => e.stopPropagation()}
              className={cn(
                'min-w-0 flex-1 h-6 px-1.5 rounded-full',
                'text-sm font-normal text-foreground',
                'bg-transparent outline-none',
                'border-[1.5px] border-[var(--focus-ring)]',
              )}
            />
          ) : (
            // shrink 而非 flex-1:让远程图标紧跟项目名,不被推到行尾
            // (2026-08-12 用户裁决,与会话行的标题 + 远程图标同款)。
            <span data-sidebar-project-title className="min-w-0 max-w-full shrink truncate">{project.displayName}</span>
          )}
          {!isEditingName && isDeviceLink && !hideRemoteMachineLabel ? (
            <RemoteProjectIcon
              kind="device-link"
              deviceId={project.deviceLinkDeviceId}
              deviceInfo={{ fallbackName: project.deviceLinkDeviceName }}
              connectionStatus={project.deviceLinkConnectionStatus}
              className="text-[var(--folder-item-icon)]"
            />
          ) : !isEditingName && !isDeviceLink && isRemote ? (
            <Tip text={remoteIdentity?.displayLabel ?? project.remoteHostId ?? ''}>
              <RemoteProjectIcon kind="ssh" className="text-[var(--folder-item-icon)]" />
            </Tip>
          ) : null}
          {/* 远程机器标注:按设备分组时段头已写明归属,行内不再重复(hideRemoteMachineLabel)。
              device-link 项目的图标已是那台电脑自己的形态,悬停弹出设备信息卡,不再追加文字;
              SSH 只有通用地球图标,仍保留 endpoint 文字。 */}
          {!isEditingName && remoteIdentity && !hideRemoteMachineLabel && !isDeviceLink ? (
            <span
              title={remoteIdentity.displayLabel}
              className="max-w-[45%] shrink truncate text-11 text-[var(--cmd-palette-item-meta)]"
            >
              {remoteIdentity.displayLabel}
            </span>
          ) : null}
          {!isEditingName && projectMuted ? (
            <Tip text={t('projectSettings.muteNotificationsHint')}>
              <span
                aria-label={t('projectSettings.muteNotifications')}
                className="inline-flex shrink-0 items-center text-[var(--cmd-palette-item-meta)]"
              >
                <BellOff size={13} strokeWidth={1.8} aria-hidden="true" />
              </span>
            </Tip>
          ) : null}
          {/* 展开/收起指示箭头:默认在标题右侧、hover 才渐显(参考 MivoCanvas 的
              row-hover-arrow;仅 opacity 渐显,不做位移,守 docs/design-rules/cindy-design-system.md §14.4)。
              加强层级下已由左侧常驻树形箭头承载折叠状态，不再重复绘制。 */}
          {!isEditingName && !strongerHierarchy && (
            <Chevron
              size={13}
              strokeWidth={2}
              aria-hidden
              className="shrink-0 text-[var(--cmd-palette-item-meta)] opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100"
            />
          )}
        </div>
        {/* 右侧状态槽几何与 SessionItem 同一份:ml-auto + h-6 + 16px 指示器入流,
            hover 时 invisible spacer 把槽撑成按钮宽。绿/红点因此与任务行同大小、
            同右边缘(pr-2 + size-4 槽 + size-2 圆点)。 */}
        {!isEditingName && (
          <div className="group/slot relative ml-auto flex h-6 shrink-0 items-center justify-end">
            <div className="grid h-6 grid-cols-[max-content] items-center justify-items-end">
              {isCollapsed && collapsedStatusTone ? (
                <div
                  className={cn(
                    'col-start-1 row-start-1 flex items-center gap-1',
                    'transition-opacity duration-[120ms]',
                    'group-hover:opacity-0 group-focus-within/slot:opacity-0',
                    menuPos !== null && 'opacity-0',
                  )}
                >
                  <SidebarRightStatusIndicator kind={collapsedStatusTone} isActive={false} />
                </div>
              ) : null}
              <div
                aria-hidden
                className={cn(
                  'invisible col-start-1 row-start-1 h-6 items-center gap-0.5',
                  menuPos !== null
                    ? 'flex'
                    : 'hidden group-hover:flex group-focus-within/slot:flex',
                )}
              >
                <span className="size-5 shrink-0" />
                <span className="size-5 shrink-0" />
              </div>
              <div
                className={cn(
                  'absolute right-0 top-0 flex h-6 items-center gap-0.5',
                  menuPos !== null
                    ? 'opacity-100'
                    : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100',
                )}
              >
                {/* More 按钮 —— 点击锚定 menuPos 到按钮正下方,复用下面同一份
                    DropdownMenu(右键也走它,菜单 items 一份维护)。原本 Search /
                    ShowFiles / OpenInExplorer 三个独立按钮整合到这个菜单里。 */}
                <ProjectAction
                  label={t('ccAgent.common.moreActions')}
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setMenuPos({ x: rect.left, y: rect.bottom + 2 });
                  }}
                >
                  <EllipsisVertical size={14} strokeWidth={2} />
                </ProjectAction>
                {/* delayed-create:在此目录新建会话——保留为独立按钮(primary 操作,
                    跟 SessionItem 的 Archive/Undo 等位)。父层会预填 workingDir 到
                    newMakerDraft store 并 navigate('/cc-agent/new')。vendor 由
                    NewMakerDraftRoute 内的 segmented switcher 决定(默认走用户上次选择)。 */}
                <ProjectAction
                  label={
                    projectWritesBlocked
                      ? t('ccAgent.remoteSession.actionsUnavailable')
                      : t('ccAgent.sidebar.projectAction.newInDirectory')
                  }
                  disabled={projectWritesBlocked}
                  onClick={handleCreateInProject}
                >
                  <SquarePen size={14} strokeWidth={2} />
                </ProjectAction>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 右键菜单：与消息流图片右键菜单（ChatImageView）同款 DropdownMenu。 */}
      <DropdownMenu
        open={menuPos !== null}
        onOpenChange={(open) => {
          if (!open) setMenuPos(null);
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: menuPos?.x ?? 0,
              top: menuPos?.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          // 统一菜单 surface(menuStyles):与 SessionItem / Dialogue / 自动化 等同款
          className="min-w-[160px] overflow-hidden"
        >
          <ProjectMenuItems
            project={project}
            statusFilter={statusFilter}
            onSettings={onSettings}
            onCreateInProject={handleCreateInProject}
            onOpenConversationSearch={onOpenConversationSearch}
            onBrowseFiles={onBrowseFiles}
            onOpenInExplorer={onOpenInExplorer}
            onArchiveAll={onArchiveAll}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
});

type ProjectMenuProps = Pick<
  ProjectHeaderProps,
  | 'project'
  | 'statusFilter'
  | 'onCreateInProject'
  | 'onOpenConversationSearch'
  | 'onBrowseFiles'
  | 'onOpenInExplorer'
  | 'onArchiveAll'
  | 'onSettings'
>;

export function ProjectMenuItems({
  project,
  statusFilter,
  onSettings,
  onCreateInProject,
  onOpenConversationSearch,
  onBrowseFiles,
  onOpenInExplorer,
  onArchiveAll: handleArchiveAll,
}: ProjectMenuProps) {
  const { t } = useTranslation();
  const projectWritesBlocked = isDeviceLinkWriteBlocked(project);
  const projectInfo = useProjectInfo(project.deviceLinkDeviceId ?? null);
  const hostKey = projectHostKey(project);
  const projectMuted = resolveProjectNotificationsMuted(projectInfo, hostKey);
  const canToggleMute =
    !!hostKey &&
    !!projectInfo?.ownerStamp &&
    (projectInfo.settingsVersion ?? 0) >= HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED;
  const isRemote = project.scope === 'remote';
  const platform = window.electronAPI?.platform;
  const openProjectFolderLabel = platform === 'darwin'
    ? 'ccAgent.sidebar.projectAction.openInFinder'
    : platform === 'win32'
      ? 'ccAgent.sidebar.projectAction.openInExplorer'
      : 'ccAgent.sidebar.projectAction.openInFileManager';
  const bulkArchiveAction = projectBulkArchiveActionForStatus(statusFilter);
  const ArchiveIcon = bulkArchiveAction === 'unarchive' ? ArchiveRestore : Archive;
  // Local links retain the original path format. Remote links carry the sidebar's
  // qualified project key so equal directory names on different hosts stay distinct.
  const linkTarget = isRemote ? project.projectKey : project.workingDir;
  const handleCopyDeepLink = useCallback(async () => {
    const link = buildProjectDeepLink(linkTarget);
    try {
      await navigator.clipboard.writeText(link);
      toast.success(t('ccAgent.sidebar.deepLink.copied'));
    } catch (err) {
      log.warn('clipboard write failed', err);
      toast.warning(t('ccAgent.sidebar.deepLink.copyFailed'));
    }
  }, [linkTarget, t]);

  return (
    <>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => onSettings(project)}>
        <Settings aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
        {t('projectSettings.title')}
      </DropdownMenuItem>
      {canToggleMute && (
        <DropdownMenuItem
          className={MENU_ITEM_CLASS}
          disabled={projectWritesBlocked}
          onSelect={() => {
            if (!projectInfo) return;
            const nextMuted = !projectMuted;
            void toggleProjectNotificationsMuted(
              { hostKey, deviceId: project.deviceLinkDeviceId ?? null },
              nextMuted,
              projectInfo,
            )
              .then(() => {
                toast.info(
                  t(nextMuted ? 'projectSettings.mutedToast' : 'projectSettings.unmutedToast'),
                );
              })
              .catch(() => toast.error(t('projectSettings.muteFailed')));
          }}
        >
          {projectMuted ? (
            <Bell aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
          ) : (
            <BellOff aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
          )}
          {t(
            projectMuted
              ? 'ccAgent.sidebar.sessionMenu.unmuteNotifications'
              : 'ccAgent.sidebar.sessionMenu.muteNotifications',
          )}
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        disabled={projectWritesBlocked}
        onSelect={() => onCreateInProject(project)}
      >
        <SquarePen aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
        {t('ccAgent.common.newSession')}
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={() => {
          onOpenConversationSearch(project);
        }}
        className={MENU_ITEM_CLASS}
      >
        <Search aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
        {t('ccAgent.sidebar.projectAction.search')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        disabled={projectWritesBlocked}
        onSelect={() => onBrowseFiles(project)}
      >
        <PanelLeft aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
        {t('ccAgent.sidebar.projectAction.showFiles')}
      </DropdownMenuItem>
      {!isRemote && (
        <DropdownMenuItem onSelect={() => onOpenInExplorer(project.workingDir)} className={MENU_ITEM_CLASS}>
          <FolderOpen aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
          {t(openProjectFolderLabel)}
        </DropdownMenuItem>
      )}
      <HideProjectMenuItem project={project} />
      <DropdownMenuItem onSelect={handleCopyDeepLink} className={MENU_ITEM_CLASS}>
        <Link2 aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
        {t('ccAgent.sidebar.projectAction.copyDeepLink')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={projectWritesBlocked}
        onSelect={() => {
          handleArchiveAll(project);
        }}
        className={MENU_ITEM_CLASS}
      >
        <ArchiveIcon aria-hidden="true" className={PROJECT_MENU_ICON_CLASS} />
        {t(
          bulkArchiveAction === 'unarchive'
            ? 'ccAgent.sidebar.projectAction.unarchiveAll'
            : 'ccAgent.sidebar.projectAction.archivedAll',
        )}
      </DropdownMenuItem>
    </>
  );
}

interface ProjectActionProps {
  label: string;
  /** 事件参数可选 —— More 按钮用 e.currentTarget 拿 BoundingRect 锚定菜单位置,
   *  其它直接动作按钮(SquarePen)忽略事件即可。 */
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: React.ReactNode;
}

/** Project Header 右侧图标按钮——尺寸/视觉与 SessionItem 的 ⋮ 同套规格。 */
function ProjectAction({ label, onClick, disabled = false, children }: ProjectActionProps) {
  return (
    <Tip text={label}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          if (disabled) return;
          onClick(e);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        className={cn(
          'shrink-0 size-5 flex items-center justify-center rounded-lg',
          'text-sidebar-action-icon hover:text-foreground',
          'hover:bg-sidebar-item-hover focus:outline-none',
          'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
        )}
      >
        {children}
      </button>
    </Tip>
  );
}
