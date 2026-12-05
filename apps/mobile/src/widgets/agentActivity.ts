import { isSharedTaskPeer, type HostTaskActivityCompanion } from '@cindy/device-link';
import { isTeammateOwnInboxTask, taskInboxSection, taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  isSessionProjectNotificationsMuted,
  type ProjectAliasesByDevice,
} from '@cindy/maker-shared/project-alias-sync';
import { normalizeProjectOrderPath } from '@cindy/maker-shared/project-order-sync';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import {
  activeContentFilterCount,
  DEFAULT_HOME_FILTERS,
  HOME_DIALOGUE_FILTER_KEY,
  projectFilterIncludes,
  type HomeContentFilters,
  type HomeFilterSelection,
} from '@/session/homeDisplaySettings';
import { createHomeTaskContentPredicate } from '@/session/homeContentFilters';
import type { HomeStatusFilter } from '@/session/homeListPriority';
import type { HomeTaskFilterMetadata } from '@/session/homeTaskFilterMetadata';
import type { HomeViewPreferences } from '@/session/homeViewPreferenceStore';
import {
  normalizeTaskTeammateSelection,
  taskTeammateId,
  taskTeammateKey,
} from '@/session/teammateTaskSource';
import type { RemoteSession } from '@/session/types';
import { isSharedHomeSession } from '@/session/sharedHomeGroup';

export interface AgentActivityState {
  status: 'attention' | 'running' | 'completed' | 'error';
  title: string;
  detail: string;
  count: number;
  runningCount: number;
  attentionCount: number;
  url: string;
  staleDetail: string;
  /** Companion the selected task speaks for while it waits or has replied. Optional in
   * `CindyAgentActivityAttributes.ContentState`; older payloads and APNs updates omit it. */
  companion?: HostTaskActivityCompanion;
}

export interface MobileLiveActivityFilterScope {
  selectedDeviceId: string | null;
  taskListMode: 'tasks' | 'inbox';
  statusFilter: HomeStatusFilter;
  filters: HomeFilterSelection;
}

export interface ProjectAgentActivityOptions {
  scope?: MobileLiveActivityFilterScope;
  nowMs?: number;
  isRunning?: (session: RemoteSession) => boolean;
  pendingInteractionCount?: (session: RemoteSession) => number;
  visibleWorkerIds?: ReadonlySet<string>;
  projectAliases?: ProjectAliasesByDevice;
  inboxCompletePreviewIds?: ReadonlySet<string>;
  cloudTeammateIds?: ReadonlySet<string>;
  cindyTeammateIds?: ReadonlySet<string>;
  homeMetadata?: HomeTaskFilterMetadata;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

function isCindyMakeSession(session: Pick<RemoteSession, 'source'>): boolean {
  return session.source === 'cindy-make' || session.source === 'cindy-make-merge';
}

function isDialogueSession(session: RemoteSession): boolean {
  return !isCindyMakeSession(session)
    && !session.companion?.taskProjectDir
    && (session.workspaceKind === 'dialogue' || !session.workingDir);
}

function mobileProjectGroupKey(session: RemoteSession): string {
  const deviceId = (session.canonicalDeviceId ?? session.deviceLinkDeviceId)?.trim() || '__unknown_device__';
  if (isCindyMakeSession(session)) return `cindy-make:${encodeURIComponent(deviceId)}`;
  return `device:${encodeURIComponent(deviceId)}:${normalizeProjectOrderPath(sessionTaskProjectDirectory(session) ?? '__unknown_project__')}`;
}

/** Resolve the Home filter/hide/device scope active for the current list mode (matching HomeSurface). */
export function resolveMobileLiveActivityFilterScope(
  preferences: HomeViewPreferences,
  cloudTeammateIds: ReadonlySet<string> = EMPTY_ID_SET,
  cindyTeammateIds: ReadonlySet<string> = EMPTY_ID_SET,
): MobileLiveActivityFilterScope {
  const taskListMode: 'tasks' | 'inbox' = preferences.taskListMode === 'inbox' ? 'inbox' : 'tasks';
  const rawDeviceId = preferences.selectedDevice?.deviceId?.trim() || null;
  const selectedDeviceId = rawDeviceId && !isSharedTaskPeer(rawDeviceId) ? rawDeviceId : null;
  const rawFilters = taskListMode === 'inbox'
    ? preferences.inboxFilters ?? DEFAULT_HOME_FILTERS
    : preferences;
  return {
    selectedDeviceId,
    taskListMode,
    statusFilter: preferences.statusFilter,
    filters: {
      projectFilter: rawFilters.projectFilter,
      pluginFilter: rawFilters.pluginFilter,
      vendorFilter: rawFilters.vendorFilter,
      lastActivityFilter: rawFilters.lastActivityFilter,
      hideAutomations: rawFilters.hideAutomations === true,
      hideIm: rawFilters.hideIm === true,
      hideTaskCreated: rawFilters.hideTaskCreated === true,
      teammateFilter: normalizeTaskTeammateSelection(
        rawFilters.teammateFilter,
        cloudTeammateIds,
        cindyTeammateIds,
      ),
    },
  };
}

/** Inbox itself narrows live tasks, even when all of its content filters are off. */
export function hasActiveMobileLiveActivityFilters(scope: MobileLiveActivityFilterScope): boolean {
  if (scope.selectedDeviceId !== null) return true;
  if (scope.taskListMode === 'inbox' || scope.statusFilter === 'archived') return true;
  return activeContentFilterCount(toHomeContentFilters(scope.filters)) > 0;
}

function toHomeContentFilters(filters: HomeFilterSelection): HomeContentFilters {
  return {
    hideAutomations: filters.hideAutomations,
    hideIm: filters.hideIm,
    hideTaskCreated: filters.hideTaskCreated,
    projects: filters.projectFilter,
    teammates: filters.teammateFilter,
    plugins: filters.pluginFilter,
    vendor: filters.vendorFilter,
    lastActivity: filters.lastActivityFilter,
  };
}

/**
 * Eligibility from the Home row alone, shared by fresh publication and offline retention.
 * Inbox rules that require fresh activity signals are evaluated separately.
 * - selectedDeviceId and tasks-mode statusFilter='archived' apply to all tasks (including pinned).
 * - Ordinary pinned rows bypass content filters. Shared rows, including pinned ones,
 *   live in Home's shared group and skip only the project filter.
 */
export function createMobileLiveActivityScopeMatcher(
  scope: MobileLiveActivityFilterScope | undefined,
  options?: Pick<ProjectAgentActivityOptions, 'nowMs' | 'visibleWorkerIds' | 'cloudTeammateIds' | 'cindyTeammateIds' | 'homeMetadata'>,
) {
  const nowMs = options?.nowMs ?? Date.now();
  const cloudIds = options?.cloudTeammateIds ?? EMPTY_ID_SET;
  const cindyIds = options?.cindyTeammateIds ?? EMPTY_ID_SET;
  const matchesContent = scope && createHomeTaskContentPredicate(toHomeContentFilters(scope.filters), nowMs);
  return (session: RemoteSession, visibleWorkerIds = options?.visibleWorkerIds): boolean => {
    const deviceId = session.deviceLinkDeviceId;
    if (session.status !== 'active' || session.cacheSeeded || session.pendingLocalCreation || !deviceId) return false;
    if (session.orcaRole === 'worker' && !visibleWorkerIds?.has(session.id)) return false;
    if (!scope || !matchesContent) return true;
    if (scope.taskListMode === 'tasks' && scope.statusFilter === 'archived') return false;
    if (scope.selectedDeviceId !== null &&
        scope.selectedDeviceId !== deviceId && scope.selectedDeviceId !== session.canonicalDeviceId) return false;

    const shared = isSharedHomeSession(session, options?.homeMetadata?.ownedSharedSessions);
    if (session.pinnedAt && !shared) return true;
    if (scope.taskListMode === 'inbox' && !session.pinnedAt && taskSnoozeUntil(session) > nowMs) return false;
    if (!shared && scope.filters.projectFilter !== 'all') {
      const projectKey = isDialogueSession(session) ? HOME_DIALOGUE_FILTER_KEY : mobileProjectGroupKey(session);
      if (!projectFilterIncludes(scope.filters.projectFilter, projectKey)) return false;
    }
    return matchesContent({
      session,
      scheduleInfo: options?.homeMetadata?.scheduleIndex.get(session.id),
      lastActivityAt: getSessionListActivityAt(session) ?? session.createdAt,
    }, () => {
      const id = taskTeammateId(session);
      return id ? taskTeammateKey(id, deviceId, cloudIds, cindyIds) : undefined;
    });
  };
}

/** Mac island ordering, aligned with Mobile Home rows, filters, hides, mute and inbox rules. */
export function projectAgentActivity(
  sessions: readonly RemoteSession[],
  read: (session: RemoteSession) => RemoteSessionLiveActivity | null,
  labels: Record<AgentActivityState['status'], string>,
  url: (session: RemoteSession) => string,
  staleDetail: string,
  options?: ProjectAgentActivityOptions,
): AgentActivityState | null {
  const nowMs = options?.nowMs ?? Date.now();
  const scope = options?.scope;
  const matchesScope = createMobileLiveActivityScopeMatcher(scope, { ...options, nowMs });
  const candidates = sessions.flatMap(session => {
    if (!matchesScope(session)) return [];

    const activity = read(session);
    const running = Boolean(options?.isRunning?.(session)) || activity?.phase === 'running';
    const pendingCount = options?.pendingInteractionCount?.(session) ?? 0;
    const isAwaiting = pendingCount > 0 || activity?.phase === 'needs-interaction';
    const isError = activity?.phase === 'error' && activity.attention === true;
    const projectMuted = Boolean(
      options?.projectAliases && isSessionProjectNotificationsMuted(session, options.projectAliases),
    );
    const silentCompletion = activity?.turnInboxPolicy === 'silent'
      || (projectMuted && activity?.turnInboxPolicy !== 'notify');
    const isUnread = activity?.phase === 'completed' && activity.attention === true && !silentCompletion;

    if (scope?.taskListMode === 'inbox' && !session.pinnedAt) {
      const section = taskInboxSection(session, {
        waiting: isAwaiting || isError,
        running,
        unread: isUnread,
        teammate: isTeammateOwnInboxTask(session),
        turnInboxPolicy: activity?.turnInboxPolicy,
        projectMuted,
      }, nowMs);
      if (section !== 'inbox' && section !== 'working') return [];
      if (section === 'inbox' && options?.inboxCompletePreviewIds?.has(session.id)) return [];
    }

    let status: AgentActivityState['status'];
    if (isAwaiting) status = 'attention';
    else if (isError) status = 'error';
    else if (running) status = 'running';
    else if (isUnread) status = 'completed';
    else return [];

    return [{ session, status }];
  });
  const rank: Record<AgentActivityState['status'], number> = {
    attention: 0,
    error: 1,
    completed: 2,
    running: 3,
  };
  candidates.sort((a, b) => rank[a.status] - rank[b.status]);
  const selected = candidates[0];
  if (!selected) return null;
  return {
    status: selected.status,
    title: [...selected.session.title].slice(0, 100).join(''),
    // Never copy tool arguments or message previews onto a locked phone.
    detail: labels[selected.status],
    count: candidates.length,
    runningCount: candidates.filter(candidate => candidate.status === 'running').length,
    attentionCount: candidates.filter(candidate => candidate.status === 'attention').length,
    url: url(selected.session),
    staleDetail,
  };
}
