/**
 * Active partner task list rendered in the left sidebar (both List Mode and Avatar Mode).
 *
 * Uses Cindy's shared Inbox 待处理 (`inbox`) + 进行中 (`working`) definition (`summary.sidebarTasks`):
 * - Only pending / running / unread-done tasks appear in the left sidebar; settled (`已处理`)
 *   tasks automatically recede to the right-sidebar「近况 → 已完成」section without manual archiving.
 * - No redundant `主对话` row: clicking the partner row itself returns to the partner's main chat,
 *   while the chevron toggle on the partner row smoothly expands/collapses its active tasks.
 * - Clicking any task keeps/opens the partner's main chat and drills directly into Level-2 detail
 *   in the right-sidebar「近况」panel without page refresh. Hover reveals `↗` to open full-width.
 */
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Tip } from '@/components/ui/tooltip';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS } from '@/features/cc-agent/sidebar/listRowStyle';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { cn } from '@/lib/utils';
import { BotAvatar } from './BotAvatar';
import { formatBotListTimestamp } from './botListDisplay';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { BotTaskStatusIcon } from './BotTaskStatusIcon';
import type { BotWorkspaceTaskItem, BotWorkspaceTasksSummary } from './useBotWorkspaceData';

const MAX_NESTED_VISIBLE = 4;

/** Compact expand/collapse chevron mounted directly on a partner row when it has active tasks. */
export function BotNestedExpandToggle({
  expanded,
  count,
  onToggle,
}: {
  expanded: boolean;
  count: number;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  if (count <= 0) return null;
  const label = expanded ? t('bots.workspace.collapseNested') : t('bots.workspace.nestedCount', { count });
  return (
    <Tip text={label} side="right">
      <button
        type="button"
        data-testid="bot-nested-toggle"
        aria-expanded={expanded}
        aria-label={label}
        onMouseDown={(event) => {
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        className="pointer-events-auto relative z-10 flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--sidebar-list-muted)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronDown
          size={12}
          className={cn('transition-transform', !expanded && '-rotate-90')}
          aria-hidden
        />
      </button>
    </Tip>
  );
}

export interface BotSidebarNestedTasksProps {
  bot: BotChatIdentity;
  partnerRoute: string | null;
  /** Optional direct navigation state (e.g. BOT_DIRECT_ENTRY_STATE) when switching from another route. */
  partnerRouteState?: unknown;
  partnerSelected: boolean;
  cloudHome: boolean;
  summary: BotWorkspaceTasksSummary;
  expanded: boolean;
  activeTaskId: string | null;
  now: number;
}

export function BotSidebarNestedTasks({
  bot,
  partnerRoute,
  partnerRouteState,
  partnerSelected,
  cloudHome,
  summary,
  expanded,
  activeTaskId,
  now,
}: BotSidebarNestedTasksProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();

  const activeTasks = summary.sidebarTasks;
  if (activeTasks.length === 0) return null;

  const partnerSessionId = bot.sessionId ?? null;

  const ensureOnPartnerRoute = () => {
    const settingsOpen = new URLSearchParams(location.search).get('settings') === '1';
    if ((partnerSelected && !settingsOpen) || !partnerRoute) return;
    if (partnerRouteState !== undefined) {
      navigate(partnerRoute, { state: partnerRouteState });
    } else {
      navigate(partnerRoute);
    }
  };

  const openTaskInMain = async (item: BotWorkspaceTaskItem, newWindow = false) => {
    const task = item.session;
    if (task.deviceLinkDeviceId) {
      const origin = remoteProjectsStore.getSessionDeviceId(task.id);
      if (origin && origin !== task.deviceLinkDeviceId) return;
      remoteProjectsStore.pinSessionOrigin(task.deviceLinkDeviceId, task.id);
    }
    const route = await resolveSessionRoute(task.id, task);
    if (newWindow) {
      void openTargetInNewWindow(route);
      return;
    }
    navigate(route);
  };

  const openTaskInPanel = (item: BotWorkspaceTaskItem) => {
    if (!partnerSessionId || !partnerRoute) {
      void openTaskInMain(item, false);
      return;
    }
    ensureOnPartnerRoute();
    void openBotGlanceTab({
      sessionId: partnerSessionId,
      bot,
      cloudHome,
      selectedTaskId: item.session.id,
      selectedTaskDeviceId: item.session.deviceLinkDeviceId ?? null,
      userInitiated: true,
    });
  };

  const openOverview = () => {
    if (!partnerSessionId || !partnerRoute) return;
    ensureOnPartnerRoute();
    void openBotGlanceTab({
      sessionId: partnerSessionId,
      bot,
      cloudHome,
      selectedTaskId: null,
      userInitiated: true,
    });
  };

  const visibleTasks = activeTasks.slice(0, MAX_NESTED_VISIBLE);
  const hiddenCount = activeTasks.length - visibleTasks.length;

  return (
    <div className="pl-3.5" data-testid="bot-nested-container">
      <SectionCollapse collapsed={!expanded} innerClassName="flex flex-col gap-0.5 pt-1 pb-1">
        <div data-testid="bot-nested-tasks" className="flex flex-col gap-0.5">
          {visibleTasks.map((item) => {
            const task = item.session;
            const isActive = activeTaskId === task.id;
            const isDone = item.bucket === 'done';
            const title = task.title?.trim() || t('bots.collab.backgroundTask');
            const age = formatBotListTimestamp(item.activityAt, now, t);

            return (
              <div
                key={`nested:${task.deviceLinkDeviceId ?? ''}:${task.id}`}
                data-testid="bot-nested-task-row"
                data-task-bucket={item.bucket}
                data-task-status={item.status}
                className={cn(
                  'group/nested relative flex min-w-0 items-center rounded-lg transition-colors',
                  isActive
                    ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
                    : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
                )}
              >
                <button
                  type="button"
                  onMouseDown={preventMiddleClickAutoscroll}
                  onClick={(event) => {
                    if (isSidebarNewWindowActivation(event)) {
                      event.preventDefault();
                      void openTaskInMain(item, true);
                      return;
                    }
                    openTaskInPanel(item);
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    event.stopPropagation();
                    void openTaskInMain(item, true);
                  }}
                  className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <BotTaskStatusIcon status={item.status} size={12} />
                  <span
                    title={title}
                    className={cn(
                      'min-w-0 flex-1 truncate text-12 leading-[1.333]',
                      isActive
                        ? 'font-medium text-[var(--text-primary)]'
                        : isDone
                          ? 'text-[var(--sidebar-list-muted)]'
                          : 'text-[var(--sidebar-nav-text)]',
                    )}
                  >
                    {title}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {item.status === 'done' && item.attention === 'done' ? (
                      <AttentionDot tone="done" size={5} />
                    ) : null}
                    {age ? (
                      <span className="text-11 tabular-nums text-[var(--sidebar-list-muted)] group-hover/nested:hidden">
                        {age}
                      </span>
                    ) : null}
                  </span>
                </button>

                <Tip text={t('bots.workspace.openInMain')}>
                  <button
                    type="button"
                    aria-label={t('bots.workspace.openInMain')}
                    onClick={(event) => {
                      event.stopPropagation();
                      void openTaskInMain(item, isSidebarNewWindowActivation(event));
                    }}
                    className="mr-1 hidden h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--sidebar-list-muted)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] focus-visible:flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/nested:flex"
                  >
                    <ArrowUpRight size={12} aria-hidden />
                  </button>
                </Tip>
              </div>
            );
          })}

          {hiddenCount > 0 ? (
            <button
              type="button"
              data-testid="bot-nested-view-all"
              onClick={openOverview}
              className="flex h-6 items-center gap-1 rounded-lg px-2 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span className="tabular-nums">
                {t('bots.workspace.viewAllTasks', { count: activeTasks.length })}
              </span>
            </button>
          ) : null}
        </div>
      </SectionCollapse>
    </div>
  );
}

export interface IconStripPartnerTaskEntry {
  partnerKey: string;
  bot: BotChatIdentity;
  partnerRoute: string | null;
  partnerRouteState?: unknown;
  partnerSelected: boolean;
  cloudHome: boolean;
  item: BotWorkspaceTaskItem;
}

/**
 * Compact active-tasks list rendered directly beneath the Avatar Mode (icon strip) partner row
 * whenever any visible partner has active 待处理 / 进行中 tasks. Automatically disappears when
 * all partner tasks are settled (已处理) so idle Avatar Mode remains a single compact row.
 */
export function BotIconStripActiveTasks({
  entries,
  expanded,
  activeTaskId,
  now,
  onToggleExpand,
}: {
  entries: readonly IconStripPartnerTaskEntry[];
  expanded: boolean;
  activeTaskId: string | null;
  now: number;
  onToggleExpand: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();

  if (entries.length === 0) return null;

  const uniquePartnerCount = new Set(entries.map((entry) => entry.partnerKey)).size;
  const needsYouCount = entries.filter((e) => e.item.bucket === 'needsYou').length;
  const inProgressCount = entries.filter((e) => e.item.bucket === 'inProgress').length;
  const hasError = entries.some((e) => e.item.status === 'error');
  const hasAwaiting = entries.some((e) => e.item.status === 'awaiting');
  const hasUnreadDone = entries.some(
    (e) => e.item.status === 'done' && e.item.attention === 'done',
  );

  const summaryParts: string[] = [];
  if (needsYouCount > 0) summaryParts.push(t('bots.workspace.summaryNeedsYou', { count: needsYouCount }));
  if (inProgressCount > 0) summaryParts.push(t('bots.workspace.summaryInProgress', { count: inProgressCount }));
  const summaryLabel =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : t('bots.workspace.nestedCount', { count: entries.length });

  const openTaskInMain = async (item: BotWorkspaceTaskItem, newWindow = false) => {
    const task = item.session;
    if (task.deviceLinkDeviceId) {
      const origin = remoteProjectsStore.getSessionDeviceId(task.id);
      if (origin && origin !== task.deviceLinkDeviceId) return;
      remoteProjectsStore.pinSessionOrigin(task.deviceLinkDeviceId, task.id);
    }
    const route = await resolveSessionRoute(task.id, task);
    if (newWindow) {
      void openTargetInNewWindow(route);
      return;
    }
    navigate(route);
  };

  const openEntryInPanel = (entry: IconStripPartnerTaskEntry) => {
    const partnerSessionId = entry.bot.sessionId ?? null;
    if (!partnerSessionId || !entry.partnerRoute) {
      void openTaskInMain(entry.item, false);
      return;
    }
    const settingsOpen = new URLSearchParams(location.search).get('settings') === '1';
    if (!entry.partnerSelected || settingsOpen) {
      if (entry.partnerRouteState !== undefined) {
        navigate(entry.partnerRoute, { state: entry.partnerRouteState });
      } else {
        navigate(entry.partnerRoute);
      }
    }
    void openBotGlanceTab({
      sessionId: partnerSessionId,
      bot: entry.bot,
      cloudHome: entry.cloudHome,
      selectedTaskId: entry.item.session.id,
      selectedTaskDeviceId: entry.item.session.deviceLinkDeviceId ?? null,
      userInitiated: true,
    });
  };

  const visibleEntries = entries.slice(0, MAX_NESTED_VISIBLE);
  const hiddenCount = entries.length - visibleEntries.length;

  return (
    <div data-testid="bot-icons-active-tasks" className="pr-0 pl-3 pb-1">
      <button
        type="button"
        data-testid="bot-icons-active-toggle"
        aria-expanded={expanded}
        onClick={onToggleExpand}
        className="flex h-6 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {expanded ? (
          <ChevronDown size={11} className="shrink-0" aria-hidden />
        ) : (
          <ChevronRight size={11} className="shrink-0" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate tabular-nums">{summaryLabel}</span>
        {!expanded ? (
          <span className="flex shrink-0 items-center gap-1.5">
            {hasError ? <BotTaskStatusIcon status="error" size={11} /> : null}
            {hasAwaiting ? <BotTaskStatusIcon status="awaiting" size={11} /> : null}
            {inProgressCount > 0 ? <BotTaskStatusIcon status="running" size={11} /> : null}
            {hasUnreadDone ? <AttentionDot tone="done" size={5} /> : null}
          </span>
        ) : null}
      </button>

      <SectionCollapse collapsed={!expanded} innerClassName="flex flex-col gap-0.5 pt-0.5">
        {visibleEntries.map((entry) => {
          const { item, bot } = entry;
          const task = item.session;
          const isActive = activeTaskId === task.id;
          const title = task.title?.trim() || t('bots.collab.backgroundTask');
          const age = formatBotListTimestamp(item.activityAt, now, t);

          return (
            <div
              key={`icon-task:${entry.partnerKey}:${task.id}`}
              data-testid="bot-icons-task-row"
              data-task-bucket={item.bucket}
              data-task-status={item.status}
              className={cn(
                'group/nested relative flex min-w-0 items-center rounded-lg transition-colors',
                isActive
                  ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
                  : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
              )}
            >
              <button
                type="button"
                onMouseDown={preventMiddleClickAutoscroll}
                onClick={(event) => {
                  if (isSidebarNewWindowActivation(event)) {
                    event.preventDefault();
                    void openTaskInMain(item, true);
                    return;
                  }
                  openEntryInPanel(entry);
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  event.stopPropagation();
                  void openTaskInMain(item, true);
                }}
                className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <BotTaskStatusIcon status={item.status} size={12} />
                {uniquePartnerCount > 1 ? <BotAvatar bot={bot} size="xs" /> : null}
                <span
                  title={title}
                  className={cn(
                    'min-w-0 flex-1 truncate text-12 leading-[1.333]',
                    isActive
                      ? 'font-medium text-[var(--text-primary)]'
                      : 'text-[var(--sidebar-nav-text)]',
                  )}
                >
                  {title}
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {item.status === 'done' && item.attention === 'done' ? (
                    <AttentionDot tone="done" size={5} />
                  ) : null}
                  {age ? (
                    <span className="text-11 tabular-nums text-[var(--sidebar-list-muted)] group-hover/nested:hidden">
                      {age}
                    </span>
                  ) : null}
                </span>
              </button>

              <Tip text={t('bots.workspace.openInMain')}>
                <button
                  type="button"
                  aria-label={t('bots.workspace.openInMain')}
                  onClick={(event) => {
                    event.stopPropagation();
                    void openTaskInMain(item, isSidebarNewWindowActivation(event));
                  }}
                  className="mr-1 hidden h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--sidebar-list-muted)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] focus-visible:flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/nested:flex"
                >
                  <ArrowUpRight size={12} aria-hidden />
                </button>
              </Tip>
            </div>
          );
        })}

        {hiddenCount > 0 && visibleEntries[0] ? (
          <button
            type="button"
            onClick={() => {
              const first = visibleEntries[0];
              if (!first?.bot.sessionId || !first.partnerRoute) return;
              if (!first.partnerSelected) {
                if (first.partnerRouteState !== undefined) {
                  navigate(first.partnerRoute, { state: first.partnerRouteState });
                } else {
                  navigate(first.partnerRoute);
                }
              }
              void openBotGlanceTab({
                sessionId: first.bot.sessionId,
                bot: first.bot,
                cloudHome: first.cloudHome,
                selectedTaskId: null,
                userInitiated: true,
              });
            }}
            className="flex h-6 items-center gap-1 rounded-lg px-2.5 text-left text-11 leading-[1.333] text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]"
          >
            <span className="tabular-nums">
              {t('bots.workspace.viewAllTasks', { count: entries.length })}
            </span>
          </button>
        ) : null}
      </SectionCollapse>
    </div>
  );
}
