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
  GitBranch,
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
import { useExpandLocatedGroup } from '../useSidebarSessionLocator';
import { SessionEntryList } from '../SessionEntryList';
import type { SessionClickHandler } from '../SessionItem';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';
import type { ProjectWorktreeGroup } from '../../lib/mainListModel';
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
import { AddFolderAsProjectMenuItem } from '../AddFolderAsProject';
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
  resolveProjectNotificationsMuted,
} from '@cindy/maker-shared/project-alias-sync';
import { toggleProjectNotificationsMuted, useProjectInfo } from '../../hooks/useProjectInfo';
import { projectHostKey } from '../ProjectSettingsDialog';
import { resolveProjectBranchLabel, useProjectGitBranch } from '../useProjectGitBranch';

const log = createLogger('ProjectNode');
const PROJECT_MENU_ICON_CLASS = 'size-4 shrink-0 text-muted-foreground';

export interface ProjectNodeProps {
  project: ProjectNodeData;
  displaySessions?: ProjectNodeData['sessions'];
  worktreeGroups?: readonly ProjectWorktreeGroup[];
  directSessions?: ProjectNodeData['sessions'];
  collapsedWorktrees?: ReadonlySet<string>;
  onToggleWorktree?: (key: string) => void;
  inboxMode?: boolean;
  hideInboxActions?: boolean;
  sessionVariant?: 'text' | 'list';
  statusFilter: FilterStatus;
  isCollapsed: boolean;
  collapsedAttentionTone?: CollapsedProjectAttentionTone | null;
  parentSectionCollapsed: boolean;
  activeSessionId?: string;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  disableSessionCollapse: boolean;
  hideRemoteMachineLabel?: boolean;
  lamp?: SessionLampAggregate;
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
  onCreateInProject: (project: ProjectNodeData) => void;
  onOpenConversationSearch: (project: ProjectNodeData) => void;
  onOpenInExplorer: (workingDir: string) => void;
  onBrowseFiles: (project: ProjectNodeData) => void;
  onArchiveAll: (project: ProjectNodeData) => void;
}

export const ProjectNode = memo(function ProjectNode({
  project,
  displaySessions,
  worktreeGroups,
  directSessions,
  collapsedWorktrees,
  onToggleWorktree,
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

      <SectionCollapse collapsed={isCollapsed} data-no-drag>
        <div className="flex flex-col gap-0.5 pt-0.5">
          {(!worktreeGroups || (directSessions?.length ?? 0) > 0) && (
            <SessionEntryList
              sessions={worktreeGroups ? (directSessions ?? []) : (displaySessions ?? project.sessions)}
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
          )}
          {worktreeGroups?.map((group) => (
            <WorktreeGroupNode
              key={group.key}
              group={group}
              collapsed={collapsedWorktrees?.has(group.key) === true}
              onToggle={() => onToggleWorktree?.(group.key)}
              parentSectionCollapsed={isCollapsed || parentSectionCollapsed}
              inboxMode={inboxMode}
              hideInboxActions={hideInboxActions}
              activeSessionId={activeSessionId}
              runningSessionIds={runningSessionIds}
              attachedSessionIds={attachedSessionIds}
              notifications={notifications}
              scheduleSessionIndex={scheduleSessionIndex}
              selectedSessionIds={selectedSessionIds}
              disableSessionCollapse={disableSessionCollapse}
              foldExemptSessionIds={foldExemptSessionIds}
              onSessionClick={onSessionClick}
              onAction={onAction}
              onRename={onRename}
              onTogglePin={onTogglePin}
              onMoveSession={onMoveSession}
              projectOptions={projectOptions}
              onScheduleAction={onScheduleAction}
              hideRemoteIcon={hideRemoteMachineLabel}
              sessionVariant={sessionVariant}
            />
          ))}
        </div>
      </SectionCollapse>
    </div>
  );
});

function WorktreeGroupNode({
  group,
  collapsed,
  onToggle,
  parentSectionCollapsed,
  inboxMode,
  hideInboxActions,
  activeSessionId,
  runningSessionIds,
  attachedSessionIds,
  notifications,
  scheduleSessionIndex,
  selectedSessionIds,
  disableSessionCollapse,
  foldExemptSessionIds,
  onSessionClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions,
  onScheduleAction,
  hideRemoteIcon,
  sessionVariant,
}: {
  group: ProjectWorktreeGroup;
  collapsed: boolean;
  onToggle: () => void;
  parentSectionCollapsed: boolean;
  inboxMode: boolean;
  hideInboxActions: boolean;
  activeSessionId?: string;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  disableSessionCollapse: boolean;
  foldExemptSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: ProjectNodeProps['onAction'];
  onRename: ProjectNodeProps['onRename'];
  onTogglePin: ProjectNodeProps['onTogglePin'];
  onMoveSession?: ProjectNodeProps['onMoveSession'];
  projectOptions?: ProjectNodeProps['projectOptions'];
  onScheduleAction: ProjectNodeProps['onScheduleAction'];
  hideRemoteIcon: boolean;
  sessionVariant: 'text' | 'list';
}) {
  useExpandLocatedGroup(collapsed, group.sessions, onToggle);
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <div
      data-worktree-group={group.key}
      data-worktree-path={group.path}
      className="relative flex w-full select-none flex-col"
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        title={group.path}
        data-native-title="truncated-text"
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle();
          }
        }}
        className={cn(
          'group flex h-7 w-full cursor-pointer items-center gap-2 rounded-full pl-3 pr-2',
          'text-xs font-medium text-[var(--sidebar-list-muted)]',
          'transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
          'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
        )}
      >
        <GitBranch
          size={13}
          strokeWidth={1.8}
          className="shrink-0 text-[var(--cmd-palette-item-meta)]"
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate">{group.name}</span>
        <Chevron
          size={13}
          strokeWidth={2}
          aria-hidden
          className="shrink-0 text-[var(--cmd-palette-item-meta)]"
        />
      </div>
      <SectionCollapse collapsed={collapsed} data-no-drag>
        <div className="flex flex-col gap-0.5 pt-0.5 pl-2">
          <SessionEntryList
            sessions={group.sessions}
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
            sectionCollapsed={parentSectionCollapsed || collapsed}
            hideRemoteIcon={hideRemoteIcon}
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
}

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

type ProjectRenamePhase = 'idle' | 'editing' | 'saving';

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
  const isRemote = project.scope === 'remote';
  const isDeviceLink = project.deviceLinkDeviceId != null;
  const remoteIdentity = getRemoteProjectMachineIdentity(project);
  const projectWritesBlocked = isDeviceLinkWriteBlocked(project);
  const projectInfo = useProjectInfo(project.deviceLinkDeviceId ?? null);
  const projectMuted = resolveProjectNotificationsMuted(projectInfo, projectHostKey(project));
  const branchHead = useProjectGitBranch(project);
  const detachedBranchLabel = t('ccAgent.gitContext.detached');
  const branchLabel = resolveProjectBranchLabel(branchHead, detachedBranchLabel);
  const Chevron = isCollapsed ? ChevronRight : ChevronDown;
  const collapsedStatusTone =
    collapsedAttentionTone === 'error'
      ? 'error'
      : lamp?.dotTone === 'awaiting'
        ? 'awaiting'
        : projectMuted && collapsedAttentionTone === 'done'
          ? null
          : collapsedAttentionTone;
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [renamePhase, setRenamePhase] = useState<ProjectRenamePhase>('idle');
  const renamePhaseRef = useRef<ProjectRenamePhase>('idle');
  const isEditingName = renamePhase !== 'idle';
  const isSavingName = renamePhase === 'saving';
  const [editValue, setEditValue] = useState(project.displayName);
  const inputRef = useRef<HTMLInputElement>(null);

  const updateRenamePhase = useCallback((phase: ProjectRenamePhase) => {
    renamePhaseRef.current = phase;
    setRenamePhase(phase);
  }, []);

  const beginRename = useCallback(() => {
    if (renamePhaseRef.current !== 'idle') return;
    setMenuPos(null);
    setEditValue(project.displayName);
    updateRenamePhase('editing');
  }, [project.displayName, updateRenamePhase]);

  const commitRename = useCallback(async () => {
    if (renamePhaseRef.current !== 'editing') return;
    const trimmed = editValue.trim();
    if (trimmed === project.displayName) {
      updateRenamePhase('idle');
      return;
    }
    updateRenamePhase('saving');
    try {
      await onRenameProject(project, trimmed);
      updateRenamePhase('idle');
    } catch {
      updateRenamePhase('editing');
    }
  }, [editValue, onRenameProject, project, updateRenamePhase]);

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
      <div
        data-project-header="true"
        data-scroll-key={`g:${project.projectKey}`}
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
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
        className={cn(
          'group flex h-8 w-full items-center gap-2.5 rounded-full pl-3',
          sessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
          'text-sm font-semibold text-[var(--sidebar-nav-text)]',
          isEditingName ? 'cursor-text' : 'cursor-pointer',
          'transition-colors',
          !isEditingName && 'hover:bg-sidebar-item-hover',
          located && 'bg-sidebar-item-hover',
        )}
      >
        <span
          className={cn(
            'inline-flex shrink-0',
            isCollapsed && lamp?.running
              ? 'text-[var(--status-bar-accent)] session-status-breathing'
              : 'text-[var(--sidebar-list-muted)]',
          )}
        >
          <FolderIcon size={15} strokeWidth={1.8} aria-hidden="true" />
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {isEditingName ? (
            <input
              ref={inputRef}
              value={editValue}
              aria-label={t('ccAgent.sidebar.projectAlias.inputLabel')}
              readOnly={isSavingName}
              aria-busy={isSavingName || undefined}
              onChange={(e) => {
                if (renamePhaseRef.current === 'editing') setEditValue(e.target.value);
              }}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void commitRename();
                }
                if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                  e.preventDefault();
                  if (renamePhaseRef.current === 'editing') updateRenamePhase('idle');
                }
              }}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              className={cn(
                'min-w-0 flex-1 h-6 px-1.5 rounded-full',
                'text-sm font-normal text-foreground',
                'bg-transparent outline-none',
                'border-[1.5px] border-[var(--focus-ring)]',
              )}
            />
          ) : (
            <span title={project.displayName} data-native-title="truncated-text" className="min-w-0 max-w-full shrink truncate">{project.displayName}</span>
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
          {!isEditingName && remoteIdentity && !hideRemoteMachineLabel && !isDeviceLink ? (
            <span
              title={remoteIdentity.displayLabel}
              className="max-w-[45%] shrink truncate text-11 text-[var(--cmd-palette-item-meta)]"
            >
              {remoteIdentity.displayLabel}
            </span>
          ) : null}
          {!isEditingName && branchLabel ? (
            <Tip text={t('ccAgent.gitContext.branchTooltip', { branch: branchLabel })}>
              <span
                data-project-branch={branchLabel}
                aria-label={t('ccAgent.gitContext.branchAria', { branch: branchLabel })}
                className="inline-flex min-w-0 max-w-[45%] shrink items-center gap-1 text-11 text-[var(--cmd-palette-item-meta)]"
              >
                <GitBranch size={11} strokeWidth={1.7} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{branchLabel}</span>
              </span>
            </Tip>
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
          {!isEditingName && (
            <Chevron
              size={13}
              strokeWidth={2}
              aria-hidden
              className="shrink-0 text-[var(--cmd-palette-item-meta)] opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100"
            />
          )}
        </div>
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
                <ProjectAction
                  label={t('ccAgent.common.moreActions')}
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setMenuPos({ x: rect.left, y: rect.bottom + 2 });
                  }}
                >
                  <EllipsisVertical size={14} strokeWidth={2} />
                </ProjectAction>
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
      <AddFolderAsProjectMenuItem project={project} />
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
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: React.ReactNode;
}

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
