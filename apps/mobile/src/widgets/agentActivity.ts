import { isSharedTaskPeer, type HostTaskActivityCompanion } from '@cindy/device-link';
import { isTeammateOwnInboxTask, taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { matchesPluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import {
  isSessionProjectNotificationsMuted,
  type ProjectAliasesByDevice,
} from '@cindy/maker-shared/project-alias-sync';
import { normalizeProjectOrderPath } from '@cindy/maker-shared/project-order-sync';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import {
  isAutomationSidebarSession,
  isImSidebarSession,
  type RemoteSessionLiveActivity,
} from '@cindy/maker-shared/session-list';
import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import {
  activeContentFilterCount,
  DAY_MS,
  DEFAULT_HOME_FILTERS,
  HOME_DIALOGUE_FILTER_KEY,
  isTaskCreatedSession,
  LAST_ACTIVITY_DAYS,
  matchesVendorFilter,
  projectFilterIncludes,
  type HomeFilterSelection,
} from '@/session/homeDisplaySettings';
import { activityMsFromIso, type HomeStatusFilter } from '@/session/homeListPriority';
import type { HomeViewPreferences } from '@/session/homeViewPreferenceStore';
import {
  normalizeTaskTeammateSelection,
  taskTeammateId,
  taskTeammateKey,
} from '@/session/teammateTaskSource';
import type { RemoteSession } from '@/session/types';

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
  const rawFilters: HomeFilterSelection = {
    ...DEFAULT_HOME_FILTERS,
    ...(taskListMode === 'inbox'
      ? preferences.inboxFilters
      : {
          projectFilter: preferences.projectFilter,
          teammateFilter: preferences.teammateFilter,
          pluginFilter: preferences.pluginFilter,
          vendorFilter: preferences.vendorFilter,
          lastActivityFilter: preferences.lastActivityFilter,
          hideAutomations: preferences.hideAutomations,
          hideIm: preferences.hideIm,
          hideTaskCreated: preferences.hideTaskCreated,
        }),
  };
  return {
    selectedDeviceId,
    taskListMode,
    statusFilter: preferences.statusFilter,
    filters: {
      ...rawFilters,
      teammateFilter: normalizeTaskTeammateSelection(
        rawFilters.teammateFilter,
        cloudTeammateIds,
        cindyTeammateIds,
      ),
    },
  };
}

/** True when any mobile Home filter, hide toggle, computer scope, or archived-only view narrows tasks. */
export function hasActiveMobileLiveActivityFilters(scope: MobileLiveActivityFilterScope): boolean {
  if (scope.selectedDeviceId !== null) return true;
  if (scope.taskListMode === 'tasks' && scope.statusFilter === 'archived') return true;
  const { filters } = scope;
  return activeContentFilterCount({
    hideAutomations: filters.hideAutomations,
    hideIm: filters.hideIm,
    hideTaskCreated: filters.hideTaskCreated,
    projects: filters.projectFilter,
    teammates: filters.teammateFilter,
    plugins: filters.pluginFilter,
    vendor: filters.vendorFilter,
    lastActivity: filters.lastActivityFilter,
  }) > 0;
}

/**
 * Whether a session is visible under the user's current Mobile Home device, status, hide and
 * content-filter settings. Matches HomeSurface / applyHomeContentFilters:
 * - selectedDeviceId and tasks-mode statusFilter='archived' apply to all tasks (including pinned).
 * - Content/hide filters apply to non-pinned tasks; pinned rows remain visible in the Pinned section.
 * - Project filter applies to project groups & dialogues, not shared-task peers.
 */
export function matchesMobileLiveActivityScope(
  session: RemoteSession,
  scope: MobileLiveActivityFilterScope,
  options?: {
    nowMs?: number;
    visibleWorkerIds?: ReadonlySet<string>;
    cloudTeammateIds?: ReadonlySet<string>;
    cindyTeammateIds?: ReadonlySet<string>;
  },
): boolean {
  if (session.orcaRole === 'worker' && !options?.visibleWorkerIds?.has(session.id)) return false;
  if (scope.taskListMode === 'tasks' && scope.statusFilter === 'archived') return false;
  if (scope.selectedDeviceId !== null) {
    const deviceKey = session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? null;
    if (deviceKey !== scope.selectedDeviceId && session.deviceLinkDeviceId !== scope.selectedDeviceId) {
      return false;
    }
  }
  // Pinned tasks remain visible in the Home Pinned section regardless of content/hide filters.
  if (session.pinnedAt) return true;

  const { filters } = scope;
  if (filters.hideAutomations && isAutomationSidebarSession(session)) return false;
  if (filters.hideIm && isImSidebarSession(session)) return false;
  if (filters.hideTaskCreated && isTaskCreatedSession(session)) return false;

  const cloudIds = options?.cloudTeammateIds ?? EMPTY_ID_SET;
  const cindyIds = options?.cindyTeammateIds ?? EMPTY_ID_SET;
  const teammateId = taskTeammateId(session);
  const teammateKey = teammateId
    ? taskTeammateKey(teammateId, session.deviceLinkDeviceId ?? '', cloudIds, cindyIds)
    : undefined;
  if (filters.teammateFilter === 'none') {
    if (teammateKey) return false;
  } else if (
    Array.isArray(filters.teammateFilter)
    && filters.teammateFilter.length > 0
    && (!teammateKey || !filters.teammateFilter.includes(teammateKey))
  ) {
    return false;
  }

  if (!matchesPluginSessionSource(session, filters.pluginFilter)) return false;
  if (!matchesVendorFilter(session, filters.vendorFilter)) return false;

  if (filters.lastActivityFilter !== 'all') {
    const nowMs = options?.nowMs ?? Date.now();
    const cutoff = nowMs - LAST_ACTIVITY_DAYS[filters.lastActivityFilter] * DAY_MS;
    const lastActivityAt = getSessionListActivityAt(session) ?? session.updatedAt ?? session.createdAt;
    if (activityMsFromIso(lastActivityAt) < cutoff) return false;
  }

  if (filters.projectFilter !== 'all' && !isSharedTaskPeer(session.deviceLinkDeviceId)) {
    const projectKey = isDialogueSession(session)
      ? HOME_DIALOGUE_FILTER_KEY
      : mobileProjectGroupKey(session);
    if (!projectFilterIncludes(filters.projectFilter, projectKey)) return false;
  }

  return true;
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
  const candidates = sessions.flatMap(session => {
    if (
      session.status !== 'active'
      || session.cacheSeeded
      || session.pendingLocalCreation
      || !session.deviceLinkDeviceId
    ) return [];
    if (session.orcaRole === 'worker' && !options?.visibleWorkerIds?.has(session.id)) return [];
    if (scope && !matchesMobileLiveActivityScope(session, scope, {
      nowMs,
      visibleWorkerIds: options?.visibleWorkerIds,
      cloudTeammateIds: options?.cloudTeammateIds,
      cindyTeammateIds: options?.cindyTeammateIds,
    })) return [];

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
      if (options?.inboxCompletePreviewIds?.has(session.id) && !isAwaiting && !isError && !running) {
        return [];
      }
      const section = taskInboxSection(session, {
        waiting: isAwaiting || isError,
        running,
        unread: isUnread,
        teammate: isTeammateOwnInboxTask(session),
        turnInboxPolicy: activity?.turnInboxPolicy,
        projectMuted,
      }, nowMs);
      if (section !== 'inbox' && section !== 'working') return [];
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
