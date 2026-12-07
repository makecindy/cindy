/**
 * TaskListPane — 左侧任务列表面板（支持单设备与全部设备聚合两种层级）
 * ---------------------------------------------------------------------------
 * - 单设备模式（本机 / 某台远程设备）：沿用既有 2 层结构（项目分组 → 任务行），零额外缩进。
 * - 全部设备模式（scope === 'all'）：按设备分区（全宽可折叠设备段头 + 0 额外缩进的项目分组），
 *   同名项目在不同设备下自然隔离，且每台远程设备的同步态/离线态/失败重试独立呈现在段头。
 *
 * 宽度：默认 300，由父级通过 useHorizontalResize 控制（拖拽 + 持久化），
 *      sidebar 同款 4px hit-area handle，hover 出 1px 高亮线，双击重置。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  RefreshCw,
  Search,
  SquarePen,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { normalizeWorkingDir } from '@/features/cc-agent/lib/projectGrouping';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import { useProjectLabel } from '../hooks/useProjectLabel';
import type { SchedulerRuntimeSnapshot } from '@cindy/maker-scheduler';

import { TaskListCell } from './TaskListCell';
import { STATUS_VALUES, type StatusFilter } from '../lib/statusFilter';
import {
  LOCAL_SCHEDULE_DEVICE,
  type ScopedSchedule,
} from '../lib/schedulerTransport';

const COLLAPSE_KEY = 'xdt:scheduler.collapsedProjects';
const DEVICE_COLLAPSE_KEY = 'xdt:scheduler.collapsedDevices';
const OTHER_GROUP_KEY = 'other';
const DIALOGUE_GROUP_KEY = 'dialogue';

export interface TaskListDeviceSection {
  /** 'local' 或远程 deviceId。 */
  sectionKey: string;
  deviceId: string | null;
  name: string;
  platform: string | null;
  online: boolean;
  loading: boolean;
  loadedOnce: boolean;
  error: string | null;
  items: ScopedSchedule[];
}

interface Props {
  items: ScopedSchedule[];
  /** true = 全部设备聚合视图，按 deviceSections 渲染全宽设备段头。 */
  showDeviceHeaders?: boolean;
  /** showDeviceHeaders=true 时使用的有序设备分区列表（含正在加载/失败/在线的设备）。 */
  deviceSections?: readonly TaskListDeviceSection[];
  selectedKey: string | null;
  unreadRunCounts: ReadonlyMap<string, number>;
  onSelect: (item: ScopedSchedule) => void;
  /** 当前 status 筛选值。 */
  statusFilter: StatusFilter;
  onStatusFilterChange: (v: StatusFilter) => void;
  /** 搜索框关键字（空串表示未搜索）。 */
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  onMarkAllRead?: () => void | Promise<void>;
  markingAllRead?: boolean;
  onTogglePause: (item: ScopedSchedule) => void | Promise<void>;
  onDuplicate?: (item: ScopedSchedule) => void | Promise<void>;
  onDelete: (item: ScopedSchedule) => void | Promise<void>;
  onRename?: (item: ScopedSchedule, newName: string) => void | Promise<void>;
  onPromoteToProject?: (item: ScopedSchedule) => void | Promise<void>;
  onEditProjectSchedule?: (item: ScopedSchedule) => void | Promise<void>;
  onCloneToUser?: (item: ScopedSchedule) => void | Promise<void>;
  onRemoveProjectSchedule?: (item: ScopedSchedule) => void | Promise<void>;
  onRunNow?: (item: ScopedSchedule) => void | Promise<void>;
  /** 页面级 runNow busy 守卫集合（key 为 scheduleItemKey）。 */
  runNowBusyKeys?: ReadonlySet<string>;
  /** 各设备运行期快照（key 为 'local' 或 deviceId）。 */
  runtimeSnapshotsByDevice: ReadonlyMap<string, SchedulerRuntimeSnapshot>;
  onOpenProjectConfig: (workingDir: string, deviceId: string | null) => void | Promise<void>;
  onReloadProject: (workingDir: string, deviceId: string | null) => void | Promise<void>;
  onCreateProjectSchedule: (workingDir: string, deviceId: string | null) => void;
  onRetryDevice?: (deviceId: string) => void;
  /** 单设备远程离线只读快照提示条（由父级在对应状态传入设备名）。 */
  offlineBannerDeviceName?: string | null;
  width: number;
  onResizeStart: (e: React.PointerEvent) => void;
  onResizeReset: () => void;
  pausedPrCount?: number;
  pausedPrBusy?: boolean;
  onResumeAllPausedPrs?: () => void | Promise<void>;
  onCleanMergedPausedPrs?: () => void | Promise<void>;
  /** Global automation completion notification setting; forwarded to TaskListCell for deviation pills. */
  globalAutomationNotifyEnabled?: boolean;
}

interface ProjectGroup {
  collapseKey: string;
  workingDir: string;
  rawWorkingDir: string | null;
  displayName: string;
  items: ScopedSchedule[];
  hasProjectSchedules: boolean;
  deviceId: string | null;
  deviceOnline: boolean;
}

function buildProjectGroups(
  items: readonly ScopedSchedule[],
  deviceId: string | null,
  deviceOnline: boolean,
  projectLabel: (workingDir: string) => string,
  t: (key: string) => string,
): ProjectGroup[] {
  const grouped = new Map<string, ScopedSchedule[]>();
  for (const item of items) {
    const s = item.schedule;
    const key =
      s.workspaceKind === 'dialogue'
        ? DIALOGUE_GROUP_KEY
        : normalizeScheduleWorkingDir(s.workingDir, deviceId);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(item);
    else grouped.set(key, [item]);
  }

  return [...grouped.entries()]
    .map(([key, bucketItems]) => ({
      // 本机沿用旧 collapseKey（直接 workingDir），远程加 deviceId 前缀避免与本机同名目录冲突。
      collapseKey: deviceId ? `${deviceId}::${key}` : key,
      workingDir: key,
      rawWorkingDir: bucketItems[0]?.schedule.workingDir ?? null,
      displayName:
        key === DIALOGUE_GROUP_KEY
          ? t('newChat.folderPicker.dialogue')
          : key === OTHER_GROUP_KEY
            ? t('scheduler.list.section.otherGroup')
            : projectLabel(bucketItems[0].schedule.workingDir ?? key),
      items: sortWithinGroup(bucketItems),
      hasProjectSchedules: bucketItems.some((item) => item.schedule.source === 'project'),
      deviceId,
      deviceOnline,
    }))
    .sort((a, b) => {
      if (a.workingDir === OTHER_GROUP_KEY) return 1;
      if (b.workingDir === OTHER_GROUP_KEY) return -1;
      if (a.workingDir === DIALOGUE_GROUP_KEY) return 1;
      if (b.workingDir === DIALOGUE_GROUP_KEY) return -1;
      return 0;
    });
}

const IDENTITY_LABEL = (v: string) => v;

/**
 * 与左栏渲染完全同源的「从上到下可视化键顺序」：供键盘 ↑/↓ 导航复用，
 * 保证按键步进永远与屏幕上的设备分区 → 项目分组 → 组内顺序一致。
 */
export function flattenVisualScheduleKeys(
  items: readonly ScopedSchedule[],
  showDeviceHeaders: boolean,
  deviceSections?: readonly TaskListDeviceSection[],
): string[] {
  if (showDeviceHeaders && deviceSections) {
    const keys: string[] = [];
    for (const section of deviceSections) {
      const groups = buildProjectGroups(
        section.items,
        section.deviceId,
        section.online,
        IDENTITY_LABEL,
        IDENTITY_LABEL,
      );
      for (const group of groups) {
        for (const item of group.items) keys.push(item.key);
      }
    }
    return keys;
  }
  const first = items[0];
  const groups = buildProjectGroups(
    items,
    first?.deviceId ?? null,
    first?.deviceOnline ?? true,
    IDENTITY_LABEL,
    IDENTITY_LABEL,
  );
  return groups.flatMap((group) => group.items.map((item) => item.key));
}

export function TaskListPane({
  items,
  showDeviceHeaders = false,
  deviceSections,
  selectedKey,
  unreadRunCounts,
  onSelect,
  statusFilter,
  onStatusFilterChange,
  searchQuery,
  onSearchQueryChange,
  searchInputRef,
  onMarkAllRead,
  markingAllRead = false,
  onTogglePause,
  onDuplicate,
  onDelete,
  onRename,
  onPromoteToProject,
  onEditProjectSchedule,
  onCloneToUser,
  onRemoveProjectSchedule,
  onRunNow,
  runNowBusyKeys,
  runtimeSnapshotsByDevice,
  onOpenProjectConfig,
  onReloadProject,
  onCreateProjectSchedule,
  onRetryDevice,
  offlineBannerDeviceName,
  width,
  onResizeStart,
  onResizeReset,
  pausedPrCount = 0,
  pausedPrBusy = false,
  onResumeAllPausedPrs,
  onCleanMergedPausedPrs,
  globalAutomationNotifyEnabled,
}: Props) {
  const { t } = useTranslation();
  const [collapsed, toggleCollapsed, expandProject] = useCollapsedSet(COLLAPSE_KEY);
  const [collapsedDevices, toggleCollapsedDevice, expandDevice] =
    useCollapsedSet(DEVICE_COLLAPSE_KEY);
  const projectLabel = useProjectLabel();
  const listScrollRef = useRef<HTMLDivElement>(null);

  const totalUnread = useMemo(
    () => items.reduce((sum, item) => sum + (unreadRunCounts.get(item.key) ?? 0), 0),
    [items, unreadRunCounts],
  );

  // 当前选中任务若落在已折叠的分组或设备分区内，自动展开该分组并滚入视口。
  useEffect(() => {
    if (!selectedKey) return;
    const selectedItem = items.find((item) => item.key === selectedKey);
    if (!selectedItem) return;
    const s = selectedItem.schedule;
    const workingDirKey =
      s.workspaceKind === 'dialogue'
        ? DIALOGUE_GROUP_KEY
        : normalizeScheduleWorkingDir(s.workingDir, selectedItem.deviceId);
    const collapseKey = selectedItem.deviceId
      ? `${selectedItem.deviceId}::${workingDirKey}`
      : workingDirKey;
    expandProject(collapseKey);
    if (showDeviceHeaders) {
      expandDevice(selectedItem.deviceId ?? LOCAL_SCHEDULE_DEVICE);
    }
    const rafId = requestAnimationFrame(() => {
      const container = listScrollRef.current;
      if (!container) return;
      const el = container.querySelector(`[data-schedule-key="${CSS.escape(selectedKey)}"]`);
      if (el instanceof HTMLElement && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [expandDevice, expandProject, items, selectedKey, showDeviceHeaders]);

  const runtimeLookups = useMemo(() => {
    const waitingByDevice = new Map<string, Set<string>>();
    const queuedByDevice = new Map<string, Set<string>>();
    const deferredByDevice = new Map<
      string,
      Map<string, { count: number; firstAt: number; lastReason?: string }>
    >();
    for (const [deviceKey, snapshot] of runtimeSnapshotsByDevice.entries()) {
      waitingByDevice.set(
        deviceKey,
        new Set(snapshot.waitingSchedules.map((w) => w.scheduleId)),
      );
      queuedByDevice.set(
        deviceKey,
        new Set(
          (snapshot.inFlightRuns ?? [])
            .filter((run) => run.phase === 'queued')
            .map((run) => run.scheduleId),
        ),
      );
      deferredByDevice.set(
        deviceKey,
        new Map((snapshot.deferredSchedules ?? []).map((d) => [d.scheduleId, d])),
      );
    }
    return { waitingByDevice, queuedByDevice, deferredByDevice };
  }, [runtimeSnapshotsByDevice]);

  const singleDeviceGroups = useMemo(() => {
    if (showDeviceHeaders) return [];
    const first = items[0];
    return buildProjectGroups(
      items,
      first?.deviceId ?? null,
      first?.deviceOnline ?? true,
      projectLabel,
      t,
    );
  }, [items, projectLabel, showDeviceHeaders, t]);

  const renderProjectGroups = (groups: readonly ProjectGroup[]) =>
    groups.map((group) => {
      const isCollapsed = collapsed.has(group.collapseKey);
      const isRealProject =
        group.workingDir !== OTHER_GROUP_KEY && group.workingDir !== DIALOGUE_GROUP_KEY;
      const targetWorkingDir = group.rawWorkingDir ?? group.workingDir;
      const isRemoteGroup = Boolean(group.deviceId);
      const canMutateGroup = group.deviceOnline;
      return (
        <div key={group.collapseKey} className="mb-1.5 flex flex-col">
          <div
            className={cn(
              'group/proj flex h-6 items-center gap-1 rounded-lg px-1.5',
              'cursor-pointer text-11 font-medium text-[var(--text-tertiary)] transition-colors',
              'hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]',
            )}
            onClick={() => toggleCollapsed(group.collapseKey)}
          >
            {isCollapsed ? (
              <ChevronRight size={11} strokeWidth={2} className="shrink-0 opacity-75" />
            ) : (
              <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-75" />
            )}
            <span className="min-w-0 flex-1 truncate">{group.displayName}</span>
            {isCollapsed && (
              <span className="shrink-0 pr-0.5 text-11 tabular-nums text-[var(--text-tertiary)]">
                {group.items.length}
              </span>
            )}
            {!isCollapsed && isRealProject && (
              <span
                className={cn(
                  'flex shrink-0 items-center gap-0.5',
                  'opacity-0 transition-opacity duration-[var(--motion-fast)]',
                  'group-hover/proj:opacity-100 focus-within:opacity-100',
                )}
              >
                {canMutateGroup && (
                  <button
                    type="button"
                    aria-label={t('scheduler.list.section.createProjectAria')}
                    title={t('scheduler.list.section.createProject')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCreateProjectSchedule(targetWorkingDir, group.deviceId);
                    }}
                    className="flex size-5 items-center justify-center rounded-lg text-[var(--text-tertiary)] hover:bg-[var(--confirm-btn-secondary-hover)] hover:text-[var(--msg-assistant-text)]"
                  >
                    <SquarePen size={12} strokeWidth={2} />
                  </button>
                )}
                {group.hasProjectSchedules && (
                  <>
                    <button
                      type="button"
                      aria-label={
                        isRemoteGroup
                          ? t('scheduler.list.section.copyConfigPathAria')
                          : t('scheduler.list.section.openConfigAria')
                      }
                      title={
                        isRemoteGroup
                          ? t('scheduler.list.section.copyConfigPath')
                          : t('scheduler.list.section.openConfig')
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        void onOpenProjectConfig(targetWorkingDir, group.deviceId);
                      }}
                      className="flex size-5 items-center justify-center rounded-lg text-[var(--text-tertiary)] hover:bg-[var(--confirm-btn-secondary-hover)] hover:text-[var(--msg-assistant-text)]"
                    >
                      {isRemoteGroup ? (
                        <Copy size={11} strokeWidth={2} />
                      ) : (
                        <ExternalLink size={11} strokeWidth={2} />
                      )}
                    </button>
                    {canMutateGroup && (
                      <button
                        type="button"
                        aria-label={t('scheduler.list.section.reloadAria')}
                        title={t('scheduler.list.section.reload')}
                        onClick={(e) => {
                          e.stopPropagation();
                          void onReloadProject(targetWorkingDir, group.deviceId);
                        }}
                        className="flex size-5 items-center justify-center rounded-lg text-[var(--text-tertiary)] hover:bg-[var(--confirm-btn-secondary-hover)] hover:text-[var(--msg-assistant-text)]"
                      >
                        <RefreshCw size={11} strokeWidth={2} />
                      </button>
                    )}
                  </>
                )}
              </span>
            )}
          </div>
          {!isCollapsed && (
            <ul className="flex flex-col gap-0.5 pt-0.5">
              {group.items.map((item) => {
                const s = item.schedule;
                const deviceKey = item.deviceId ?? LOCAL_SCHEDULE_DEVICE;
                const snapshot = runtimeSnapshotsByDevice.get(deviceKey);
                const waitingSet = runtimeLookups.waitingByDevice.get(deviceKey);
                const queuedSet = runtimeLookups.queuedByDevice.get(deviceKey);
                const deferredMap = runtimeLookups.deferredByDevice.get(deviceKey);
                const canMutate = item.deviceOnline;
                return (
                  <li key={item.key} data-schedule-key={item.key}>
                    <TaskListCell
                      schedule={s}
                      selected={item.key === selectedKey}
                      unreadCount={unreadRunCounts.get(item.key) ?? 0}
                      onSelect={() => onSelect(item)}
                      onTogglePause={canMutate ? () => onTogglePause(item) : undefined}
                      onDuplicate={onDuplicate ? () => onDuplicate(item) : undefined}
                      onDelete={
                        canMutate && s.source !== 'project' ? () => onDelete(item) : undefined
                      }
                      onRename={
                        canMutate && s.source !== 'project' && onRename
                          ? (_s, newName) => onRename(item, newName)
                          : undefined
                      }
                      onPromoteToProject={
                        canMutate && s.source !== 'project' && onPromoteToProject
                          ? () => onPromoteToProject(item)
                          : undefined
                      }
                      onEditProjectSchedule={
                        canMutate && s.source === 'project' && onEditProjectSchedule
                          ? () => onEditProjectSchedule(item)
                          : undefined
                      }
                      onCloneToUser={
                        canMutate && s.source === 'project' && onCloneToUser
                          ? () => onCloneToUser(item)
                          : undefined
                      }
                      onRemoveProjectSchedule={
                        canMutate && s.source === 'project' && onRemoveProjectSchedule
                          ? () => onRemoveProjectSchedule(item)
                          : undefined
                      }
                      onRunNow={canMutate && onRunNow ? () => onRunNow(item) : undefined}
                      runBusy={runNowBusyKeys?.has(item.key) ?? false}
                      waitingForResources={
                        waitingSet?.has(s.id) && snapshot
                          ? {
                              inFlight: snapshot.slotsInUse,
                              maxConcurrentRuns: snapshot.maxConcurrentRuns,
                            }
                          : undefined
                      }
                      queuedForSession={queuedSet?.has(s.id) ?? false}
                      deferredForSession={deferredMap?.get(s.id)}
                      globalAutomationNotifyEnabled={
                        item.deviceId === null ? globalAutomationNotifyEnabled : undefined
                      }
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      );
    });

  return (
    <aside
      style={{ width }}
      className={cn(
        'relative flex shrink-0 flex-col',
        'border-r border-[var(--cmd-palette-border)]',
      )}
    >
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-1.5 pt-2.5">
        <div
          className={cn(
            'flex h-[30px] items-center gap-1.5 rounded-lg border border-transparent px-2.5',
            'bg-[var(--chat-input-chip-bg)]/70 text-[var(--text-tertiary)] transition-colors',
            'focus-within:border-[var(--chat-input-border-focus)] focus-within:bg-[var(--surface-elevated)] focus-within:text-[var(--text-secondary)]',
          )}
        >
          <Search size={13} strokeWidth={2} className="shrink-0" aria-hidden />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder={t('scheduler.list.searchPlaceholder')}
            aria-label={t('scheduler.list.searchAria')}
            className="min-w-0 flex-1 bg-transparent text-12 text-[var(--msg-assistant-text)] outline-none placeholder:text-[var(--text-placeholder)]"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => onSearchQueryChange('')}
              aria-label={t('scheduler.list.clearSearchAria')}
              className="flex size-4 shrink-0 items-center justify-center rounded text-[var(--text-tertiary)] hover:text-[var(--msg-assistant-text)]"
            >
              <X size={12} strokeWidth={2} aria-hidden />
            </button>
          ) : (
            <kbd
              aria-hidden
              className="shrink-0 rounded border border-[var(--border-default)] px-1 font-mono text-10 leading-[1.6] text-[var(--text-tertiary)]"
            >
              /
            </kbd>
          )}
        </div>
        <div className="flex items-center justify-between gap-2 border-b border-[var(--cmd-palette-border)] px-0.5">
          <div role="tablist" aria-label={t('scheduler.list.filterStatusHeading')} className="flex items-center gap-3.5">
            {STATUS_VALUES.map((val) => {
              const active = statusFilter === val;
              return (
                <button
                  key={val}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onStatusFilterChange(val)}
                  className={cn(
                    'relative pb-1.5 pt-0.5 text-12 font-medium transition-colors',
                    active
                      ? 'text-[var(--msg-assistant-text)]'
                      : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
                  )}
                >
                  {t(`scheduler.list.status.${val}`)}
                  {active && (
                    <span
                      aria-hidden
                      className="absolute inset-x-0 -bottom-px h-[1.5px] rounded-full bg-[var(--msg-assistant-text)]"
                    />
                  )}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-1.5 pb-1">
            {totalUnread > 0 && onMarkAllRead && (
              <button
                type="button"
                disabled={markingAllRead}
                onClick={() => void onMarkAllRead()}
                title={t('scheduler.list.markAllReadTitle')}
                className={cn(
                  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-11 text-[var(--text-tertiary)] transition-colors',
                  'hover:bg-[var(--surface-hover)] hover:text-[var(--msg-assistant-text)]',
                  'disabled:pointer-events-none disabled:opacity-50',
                )}
              >
                <CheckCheck size={12} strokeWidth={2} aria-hidden />
                <span>{t('scheduler.list.markAllRead')}</span>
              </button>
            )}
            <span className="text-11 tabular-nums text-[var(--text-tertiary)]">
              {items.length}
            </span>
          </div>
        </div>
      </div>
      {offlineBannerDeviceName && (
        <div className="mx-3 mb-2 shrink-0 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-11 text-[var(--text-secondary)]">
          {t('scheduler.list.deviceOfflineCached', { device: offlineBannerDeviceName })}
        </div>
      )}
      {pausedPrCount > 0 && (onResumeAllPausedPrs || onCleanMergedPausedPrs) && (
        <div className="mx-3 mb-2 flex shrink-0 flex-col gap-1.5 rounded-lg border border-[var(--cmd-palette-border)] bg-[var(--chat-input-chip-bg)] px-2.5 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-11 font-medium text-[var(--msg-assistant-text)]">
              {t('scheduler.pause.prBarTitle', { count: pausedPrCount })}
            </span>
            {statusFilter === 'active' && (
              <button
                type="button"
                onClick={() => onStatusFilterChange('paused')}
                className="shrink-0 rounded text-11 text-[var(--cmd-palette-item-meta)] underline-offset-2 hover:text-[var(--msg-assistant-text)] hover:underline"
              >
                {t('scheduler.pause.viewPaused')}
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {onResumeAllPausedPrs && (
              <Button
                variant="secondary"
                size="xs"
                compact
                disabled={pausedPrBusy}
                onClick={() => void onResumeAllPausedPrs()}
                className="text-11"
              >
                {t('scheduler.pause.resumeAll')}
              </Button>
            )}
            {onCleanMergedPausedPrs && (
              <Button
                variant="secondary"
                size="xs"
                tone="quiet"
                compact
                loading={pausedPrBusy}
                onClick={() => void onCleanMergedPausedPrs()}
                className="text-11"
              >
                {pausedPrBusy ? t('scheduler.pause.checking') : t('scheduler.pause.cleanMerged')}
              </Button>
            )}
          </div>
        </div>
      )}
      <div ref={listScrollRef} className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pb-4">
        {showDeviceHeaders && deviceSections ? (
          deviceSections.map((section, idx) => {
            const isDeviceCollapsed = collapsedDevices.has(section.sectionKey);
            const groups = buildProjectGroups(
              section.items,
              section.deviceId,
              section.online,
              projectLabel,
              t,
            );
            return (
              <section
                key={section.sectionKey}
                className={cn(
                  'flex flex-col gap-1',
                  idx > 0 && 'mt-2 border-t border-[var(--border-default)] pt-2',
                )}
              >
                <div
                  className={cn(
                    'flex h-7 items-center gap-1.5 rounded-lg px-1.5',
                    'cursor-pointer text-11 font-medium text-[var(--text-secondary)] transition-colors',
                    'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                  onClick={() => toggleCollapsedDevice(section.sectionKey)}
                >
                  {isDeviceCollapsed ? (
                    <ChevronRight size={11} strokeWidth={2} className="shrink-0 opacity-70" />
                  ) : (
                    <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-70" />
                  )}
                  <DeviceIcon
                    deviceId={section.deviceId}
                    platform={section.platform}
                    name={section.name}
                    size={12}
                  />
                  <span className="min-w-0 flex-1 truncate">{section.name}</span>
                  {section.deviceId && section.online && !section.error && (
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full bg-[var(--remote-status-ready)]"
                    />
                  )}
                  {section.deviceId && !section.online ? (
                    <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
                      {t('scheduler.devicePicker.offline')}
                    </span>
                  ) : section.loading && !section.loadedOnce ? (
                    <Spinner size={11} className="shrink-0 text-[var(--text-tertiary)]" />
                  ) : section.error && !section.loadedOnce ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (section.deviceId) onRetryDevice?.(section.deviceId);
                      }}
                      className="shrink-0 rounded px-1 text-11 text-[var(--text-secondary)] underline-offset-2 hover:text-[var(--text-primary)] hover:underline"
                    >
                      {t('scheduler.devicePicker.retry')}
                    </button>
                  ) : (
                    <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
                      {section.items.length}
                    </span>
                  )}
                </div>
                {!isDeviceCollapsed && (
                  <>
                    {section.error && !section.loadedOnce ? (
                      <p className="px-2 py-1 text-11 text-[var(--text-tertiary)]">
                        {t('scheduler.devicePicker.deviceLoadFailed')}
                      </p>
                    ) : groups.length > 0 ? (
                      renderProjectGroups(groups)
                    ) : section.loadedOnce ? (
                      <p className="px-2 py-1 text-11 text-[var(--text-tertiary)]">
                        {t('scheduler.devicePicker.deviceEmptyInFilter')}
                      </p>
                    ) : null}
                  </>
                )}
              </section>
            );
          })
        ) : singleDeviceGroups.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-12 text-[var(--text-tertiary)]">
            <span>
              {searchQuery.trim()
                ? t('scheduler.list.noSearchResults')
                : t('scheduler.devicePicker.deviceEmptyInFilter')}
            </span>
            {searchQuery.trim() && (
              <button
                type="button"
                onClick={() => onSearchQueryChange('')}
                className="rounded px-2 py-0.5 text-11 text-[var(--text-secondary)] underline-offset-2 hover:text-[var(--msg-assistant-text)] hover:underline"
              >
                {t('scheduler.list.clearSearch')}
              </button>
            )}
          </div>
        ) : (
          renderProjectGroups(singleDeviceGroups)
        )}
      </div>

      {/* Resize handle — 4px hit-area，hover 出 1px Stone 高亮线（与主侧边栏同款）。 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('scheduler.list.resizeAria')}
        className="group/handle absolute right-0 top-0 z-raised h-full w-[4px] cursor-col-resize"
        onPointerDown={onResizeStart}
        onDoubleClick={onResizeReset}
      >
        <div className="absolute right-0 top-0 h-full w-px bg-transparent transition-colors group-hover/handle:bg-[var(--settings-section-desc)]" />
      </div>
    </aside>
  );
}

function useCollapsedSet(
  storageKey: string,
): [Set<string>, (key: string) => void, (key: string) => void] {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : []);
    } catch {
      return new Set();
    }
  });
  const toggle = useCallback(
    (key: string) => {
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        try {
          window.localStorage.setItem(storageKey, JSON.stringify([...next]));
        } catch {
          /* ignore quota / disabled storage */
        }
        return next;
      });
    },
    [storageKey],
  );
  const expand = useCallback(
    (key: string) => {
      setCollapsed((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        try {
          window.localStorage.setItem(storageKey, JSON.stringify([...next]));
        } catch {
          /* ignore quota / disabled storage */
        }
        return next;
      });
    },
    [storageKey],
  );
  return [collapsed, toggle, expand];
}

function normalizeScheduleWorkingDir(
  workingDir: string | null | undefined,
  deviceId: string | null,
): string {
  const normalized = normalizeWorkingDir(workingDir);
  if (!normalized) return OTHER_GROUP_KEY;
  // 远程设备可能是 POSIX 区分大小写路径，仅本机 win32 按大小写折叠。
  return !deviceId && window.electronAPI.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized;
}

function sortWithinGroup(items: ScopedSchedule[]): ScopedSchedule[] {
  return [...items].sort((a, b) => {
    const sourceA = a.schedule.source === 'project' ? 0 : 1;
    const sourceB = b.schedule.source === 'project' ? 0 : 1;
    if (sourceA !== sourceB) return sourceA - sourceB;
    const firedA = a.schedule.lastFiredAt ?? 0;
    const firedB = b.schedule.lastFiredAt ?? 0;
    if (firedA !== firedB) return firedB - firedA;
    return b.schedule.updatedAt - a.schedule.updatedAt;
  });
}
