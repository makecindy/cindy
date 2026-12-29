import { isSharedTaskPeer, type HostTaskActivityCompanion } from '@cindy/device-link';
import { isTeammateOwnInboxTask, parseTurnInboxPolicy, taskInboxSection, taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  isSessionProjectNotificationsMuted,
  type ProjectAliasesByDevice,
} from '@cindy/maker-shared/project-alias-sync';
import { normalizeProjectOrderPath } from '@cindy/maker-shared/project-order-sync';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { isTaskListSession } from '@cindy/maker-shared/session-identity';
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
  taskCreatorTeammateKey,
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
  companion?: HostTaskActivityCompanion;
  labels?: { attention: string; running: string; stale: string };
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
  ongoingOnly?: boolean;
  isRunning?: (session: RemoteSession) => boolean;
  hasRunningWorker?: (session: RemoteSession) => boolean;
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

export function resolveMobileLiveActivityFilterScope(
  preferences: HomeViewPreferences,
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
      hideGroupChat: rawFilters.hideGroupChat === true,
      teammateFilter: rawFilters.teammateFilter,
    },
  };
}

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
    hideGroupChat: filters.hideGroupChat,
    projects: filters.projectFilter,
    teammates: filters.teammateFilter,
    plugins: filters.pluginFilter,
    vendor: filters.vendorFilter,
    lastActivity: filters.lastActivityFilter,
  };
}

export function createMobileLiveActivityScopeMatcher(
  scope: MobileLiveActivityFilterScope | undefined,
  options?: Pick<
    ProjectAgentActivityOptions,
    'nowMs' | 'visibleWorkerIds' | 'cloudTeammateIds' | 'cindyTeammateIds' | 'homeMetadata' | 'pendingInteractionCount'
  > & {
    readActivity?: (session: RemoteSession) => RemoteSessionLiveActivity | null;
    scheduleIndex?: HomeTaskFilterMetadata['scheduleIndex'];
  },
) {
  const nowMs = options?.nowMs ?? Date.now();
  const cloudIds = options?.cloudTeammateIds ?? EMPTY_ID_SET;
  const cindyIds = options?.cindyTeammateIds ?? EMPTY_ID_SET;
  const matchesContent = scope && createHomeTaskContentPredicate({
    ...toHomeContentFilters(scope.filters),
    teammates: normalizeTaskTeammateSelection(scope.filters.teammateFilter, cloudIds, cindyIds),
  }, nowMs);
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
      lastActivityAt: getSessionListActivityAt(session) ?? session.createdAt,
      scheduleInfo: options?.scheduleIndex?.get(session.id) ?? null,
      liveActivity: options?.readActivity?.(session) ?? null,
      pendingInteractionCount: options?.pendingInteractionCount?.(session) ?? 0,
    }, () => options?.homeMetadata?.teammateKey?.(session) ?? taskCreatorTeammateKey(session, cloudIds, cindyIds),
    () => options?.homeMetadata?.isGroupAssistant?.(session) === true,
    () => options?.homeMetadata?.isGroupChatDerived?.(session) === true);
  };
}

export interface TaskBadgeCounts {
  waitingCount: number;
  unreadCount: number;
  runningCount: number;
  badgeCount: number;
}

interface FilteredActivityCandidate {
  session: RemoteSession;
  status: AgentActivityState['status'];
}

function collectFilteredActivityCandidates(
  sessions: readonly RemoteSession[],
  read: (session: RemoteSession) => RemoteSessionLiveActivity | null,
  options?: ProjectAgentActivityOptions,
): FilteredActivityCandidate[] {
  const nowMs = options?.nowMs ?? Date.now();
  const scope = options?.scope;
  const matchesScope = createMobileLiveActivityScopeMatcher(scope, { ...options, nowMs, readActivity: read });
  return sessions.flatMap(session => {
    if (!matchesScope(session)) return [];

    const activity = read(session);
    const running = Boolean(options?.isRunning?.(session)) || activity?.phase === 'running';
    const workerRunning = !running && Boolean(options?.hasRunningWorker?.(session));
    const pendingCount = options?.pendingInteractionCount?.(session) ?? 0;
    const isAwaiting = pendingCount > 0 || activity?.phase === 'needs-interaction';
    const isError = activity?.phase === 'error' && activity.attention === true;
    const projectMuted = Boolean(
      options?.projectAliases && isSessionProjectNotificationsMuted(session, options.projectAliases),
    );
    const turnInboxPolicy = activity?.turnInboxPolicy ?? parseTurnInboxPolicy(session.lastTurnInboxPolicy) ?? undefined;
    const silentCompletion = turnInboxPolicy === 'silent'
      || (projectMuted && turnInboxPolicy !== 'notify');
    const isUnread = activity?.phase === 'completed' && activity.attention === true && !silentCompletion;

    if (scope?.taskListMode === 'inbox' && !session.pinnedAt) {
      const section = taskInboxSection(session, {
        waiting: isAwaiting || isError,
        running: running || workerRunning,
        unread: isUnread,
        teammate: isTeammateOwnInboxTask(session),
        turnInboxPolicy,
        projectMuted,
        autoRuns: options?.homeMetadata?.autoRuns?.(session),
      }, nowMs);
      if (section !== 'inbox' && (section !== 'working' || !(running || workerRunning))) return [];
      if (section === 'inbox' && options?.inboxCompletePreviewIds?.has(session.id)) return [];
    }

    let status: AgentActivityState['status'];
    if (isAwaiting) status = 'attention';
    else if (!options?.ongoingOnly && isError) status = 'error';
    else if (running) status = 'running';
    else if (!options?.ongoingOnly && isUnread) status = 'completed';
    else if (workerRunning) status = 'running';
    else return [];

    return [{ session, status }];
  });
}

export function projectTaskBadgeCounts(
  sessions: readonly RemoteSession[],
  read: (session: RemoteSession) => RemoteSessionLiveActivity | null,
  options?: Omit<ProjectAgentActivityOptions, 'ongoingOnly'>,
): TaskBadgeCounts {
  const candidates = collectFilteredActivityCandidates(sessions, read, options);
  let waitingCount = 0;
  let unreadCount = 0;
  let runningCount = 0;
  for (const candidate of candidates) {
    if (!isTaskListSession(candidate.session) && !options?.visibleWorkerIds?.has(candidate.session.id)) continue;
    if (candidate.status === 'attention') waitingCount += 1;
    else if (candidate.status === 'error' || candidate.status === 'completed') unreadCount += 1;
    else if (candidate.status === 'running') runningCount += 1;
  }
  return {
    waitingCount,
    unreadCount,
    runningCount,
    badgeCount: waitingCount + unreadCount,
  };
}

export function projectAgentActivity(
  sessions: readonly RemoteSession[],
  read: (session: RemoteSession) => RemoteSessionLiveActivity | null,
  labels: Record<AgentActivityState['status'], string>,
  url: (session: RemoteSession) => string,
  staleDetail: string,
  options?: ProjectAgentActivityOptions,
): { row: RemoteSession; state: AgentActivityState } | null {
  const candidates = collectFilteredActivityCandidates(sessions, read, options);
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
    row: selected.session,
    state: {
      status: selected.status,
      title: [...selected.session.title].slice(0, 100).join(''),
      detail: labels[selected.status],
      count: candidates.length,
      runningCount: candidates.filter(candidate => candidate.status === 'running').length,
      attentionCount: candidates.filter(candidate => candidate.status === 'attention').length,
      url: url(selected.session),
      staleDetail,
      ...(options?.ongoingOnly
        ? { labels: { attention: labels.attention, running: labels.running, stale: staleDetail } }
        : {}),
    },
  };
}
