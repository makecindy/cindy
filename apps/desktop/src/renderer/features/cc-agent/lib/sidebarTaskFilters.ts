import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { matchesPluginSessionSource, type PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import {
  isSessionRightStatusWaitingOrError,
  type SessionRightStatus,
} from '@cindy/maker-shared/session-activity';
import {
  isAutomationHiddenSidebarSession,
  isImSidebarSession,
  resolvePluginPageListActivity,
  type RemoteSessionLiveActivityPhase,
} from '@cindy/maker-shared/session-list';
import {
  isTeammateProjectPath,
  teammateFolderName,
  teammateFolderOfProjectPath,
} from '@cindy/maker-shared/teammate-project';
import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { isGroupChatTaskSession, matchesTaskCreators } from '@/features/bots/botFollowScopes';
import type { TaskListMode } from '@/hooks/useTaskListMode';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import {
  DIALOGUE_FILTER_KEY,
  harnessFilterPredicate,
  projectFilterIncludes,
  type FilterCreators,
  type FilterLastActivity,
  type FilterProjects,
  type FilterVendor,
} from '../hooks/helpers/sidebarFilterCore';
import type { UseSidebarFilterReturn } from '../hooks/useSidebarFilter';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import {
  projectSidebarSessionActivity,
  resolveSidebarRightStatus,
  type SidebarRightStatusInput,
} from '../sidebar/sidebarRightStatus';
import { sessionActivityMs } from './dateSessionGrouping';
import { normalizeWorkingDir, projectIdentityKeyForSession } from './projectGrouping';
import { tagFilterPredicate, type FilterTags } from './sidebarTagFilter';
import {
  buildProjectKeyComparisonSet,
  projectKeyComparisonSetHas,
} from './sidebarProjectVisibility';

type TaskContentFilters = Pick<UseSidebarFilterReturn, 'lastActivity' | 'creators' | 'hideAutomations'> & {
  tags?: FilterTags;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
};

export interface SidebarDisplayFilterRules {
  mode: TaskListMode;
  hideAutomations: boolean;
  hideIm?: boolean;
  hideTaskCreated: boolean;
  hideGroupChat?: boolean;
  creators: FilterCreators;
  projects: FilterProjects;
  tags?: FilterTags;
  vendor: FilterVendor;
  lastActivity: FilterLastActivity;
  pluginSources?: PluginSessionFilter;
}

export type SidebarTaskLiveActivity = Omit<NonNullable<SidebarRightStatusInput['liveActivity']>, 'phase'> & {
  phase: RemoteSessionLiveActivityPhase;
};

export interface SidebarTaskAttentionSignals {
  attentionKinds?: ReadonlyMap<string, AttentionKind>;
  orcaLeadAttentionKinds?: ReadonlyMap<string, AttentionKind>;
  urgentSessionIds?: ReadonlySet<string>;
  localActivities?: ReadonlyMap<string, SidebarTaskLiveActivity | null>;
  remoteActivities?: (
    sessionId: string,
    deviceId: string,
  ) => SidebarTaskLiveActivity | null | undefined;
  remoteWaitingRows?: ReadonlySet<string>;
  remoteFailedScheduleRows?: ReadonlySet<string>;
  failedWorktreeSessionIds?: ReadonlySet<string>;
  pendingIssueConfirmSessionIds?: ReadonlySet<string>;
}

export interface SidebarVisibilityContext {
  rules: SidebarDisplayFilterRules;
  hiddenProjectKeys: ReadonlySet<string>;
  pinnedProjectKeys: ReadonlySet<string>;
  taskCreatorIndex: ReadonlyMap<string, ReadonlySet<string>>;
  teammatesElsewhere?: readonly string[];
  localPlatform: ProjectKeyComparisonScope;
  now?: number;
  attention?: SidebarTaskAttentionSignals;
}

export function resolveSidebarTaskRightStatus(
  session: Session,
  signals?: SidebarTaskAttentionSignals,
): SessionRightStatus {
  const isRemote = Boolean(session.deviceLinkDeviceId);
  const rowKey = isRemote ? sessionRowKey(session) : '';
  const rawLiveActivity = isRemote
    ? signals?.remoteActivities?.(session.id, session.deviceLinkDeviceId!) ?? null
    : signals?.localActivities?.get(session.id) ?? null;
  const liveActivity = resolvePluginPageListActivity(session, rawLiveActivity);
  const attentionKind = signals?.attentionKinds?.get(session.id);
  const remoteWaiting = isRemote && signals?.remoteWaitingRows?.has(rowKey) === true;
  const remoteFailedSchedule = isRemote && signals?.remoteFailedScheduleRows?.has(rowKey) === true;
  const hasNotification = attentionKind !== undefined || remoteWaiting;
  const isUrgent =
    remoteFailedSchedule
    || (!isRemote && (
      signals?.urgentSessionIds?.has(session.id) === true
      || signals?.failedWorktreeSessionIds?.has(session.id) === true
    ));
  const pendingIssueConfirm =
    !isRemote && !session.remoteHostId && signals?.pendingIssueConfirmSessionIds?.has(session.id) === true;
  return resolveSidebarRightStatus(projectSidebarSessionActivity({
    interruption: session,
    pendingIssueConfirm,
    sessionId: session.id,
    title: session.title,
    recordStatus: session.status,
    liveActivity,
    attentionKind: remoteWaiting && !attentionKind ? 'awaiting' : attentionKind,
    isUrgentFromContext: isUrgent,
    isRunning: false,
    hasAttentionNotification: hasNotification,
  }));
}

function isTaskCreatedHiddenByFilter(
  session: Session,
  attention?: SidebarTaskAttentionSignals,
): boolean {
  if (!session.createdBySession) return false;
  return !isSessionRightStatusWaitingOrError(resolveSidebarTaskRightStatus(session, attention));
}

const LAST_ACTIVITY_DAY_COUNTS: Record<Exclude<TaskContentFilters['lastActivity'], 'all'>, number> = {
  '1d': 1,
  '3d': 3,
  '7d': 7,
  '30d': 30,
};

const DAY_MS = 24 * 60 * 60 * 1000;

export function cutoffForLastActivity(
  lastActivity: TaskContentFilters['lastActivity'],
  now = Date.now(),
): number | null {
  if (lastActivity === 'all') return null;
  return now - LAST_ACTIVITY_DAY_COUNTS[lastActivity] * DAY_MS;
}

export function filterSidebarTasks(
  sessions: Session[],
  { hideAutomations, hideIm = false, hideTaskCreated = false, hideGroupChat = false, creators, lastActivity, tags }: TaskContentFilters,
  creatorIndex: ReadonlyMap<string, ReadonlySet<string>>,
  now = Date.now(),
  attention?: SidebarTaskAttentionSignals,
): Session[] {
  const cutoff = cutoffForLastActivity(lastActivity, now);
  const matchesTags = tagFilterPredicate(tags);
  if (!matchesTags && !hideAutomations && !hideIm && !hideTaskCreated && !hideGroupChat && creators === 'all' && cutoff === null) return sessions;
  return sessions.filter(session =>
    (!matchesTags || matchesTags(session))
    && (!hideAutomations || !isAutomationHiddenSidebarSession(session))
    && (!hideIm || !isImSidebarSession(session))
    && (!hideTaskCreated || !isTaskCreatedHiddenByFilter(session, attention))
    && (!hideGroupChat || !isGroupChatTaskSession(session, creatorIndex))
    && (cutoff === null || sessionActivityMs(session) >= cutoff)
    && matchesTaskCreators(session, creators, creatorIndex));
}

interface PreparedSidebarVisibility {
  rules: SidebarDisplayFilterRules;
  now: number;
  cutoff: number | null;
  vendorPredicate: ReturnType<typeof harnessFilterPredicate>;
  matchesTags: ReturnType<typeof tagFilterPredicate>;
  projectsSet: Set<string> | null;
  hiddenProjectComparisonKeys: Set<string>;
  pinnedProjectComparisonKeys: Set<string>;
  demotedFolders: Set<string>;
  taskCreatorIndex: ReadonlyMap<string, ReadonlySet<string>>;
  localPlatform: ProjectKeyComparisonScope;
  attention?: SidebarTaskAttentionSignals;
}

function prepareSidebarVisibility(context: SidebarVisibilityContext): PreparedSidebarVisibility {
  const now = context.now ?? Date.now();
  return {
    rules: context.rules,
    now,
    cutoff: cutoffForLastActivity(context.rules.lastActivity, now),
    vendorPredicate: harnessFilterPredicate(context.rules.vendor),
    matchesTags: tagFilterPredicate(context.rules.tags),
    projectsSet: context.rules.projects === 'all' ? null : new Set(context.rules.projects),
    hiddenProjectComparisonKeys: buildProjectKeyComparisonSet(
      context.hiddenProjectKeys,
      context.localPlatform,
    ),
    pinnedProjectComparisonKeys: buildProjectKeyComparisonSet(
      context.pinnedProjectKeys,
      context.localPlatform,
    ),
    demotedFolders: new Set((context.teammatesElsewhere ?? []).map(teammateFolderName)),
    taskCreatorIndex: context.taskCreatorIndex,
    localPlatform: context.localPlatform,
    attention: context.attention,
  };
}

function isSessionHiddenWithPrepared(
  session: Session,
  prepared: PreparedSidebarVisibility,
): boolean {
  const {
    rules,
    now,
    cutoff,
    vendorPredicate,
    projectsSet,
    hiddenProjectComparisonKeys,
    pinnedProjectComparisonKeys,
    demotedFolders,
    taskCreatorIndex,
    localPlatform,
  } = prepared;

  if (session.pinnedAt != null) return false;
  const isRawDialogue = session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir;
  const rawProjectKey = isRawDialogue ? null : projectIdentityKeyForSession(session);
  const inHiddenProject =
    rawProjectKey != null
    && projectKeyComparisonSetHas(hiddenProjectComparisonKeys, rawProjectKey, localPlatform);
  if (
    rawProjectKey != null
    && !inHiddenProject
    && projectKeyComparisonSetHas(pinnedProjectComparisonKeys, rawProjectKey, localPlatform)
  ) {
    return false;
  }

  const normalized: Session = inHiddenProject
    ? {
        ...session,
        workspaceKind: 'dialogue',
        ...(session.companion
          ? { companion: { ...session.companion, taskProjectDir: undefined } }
          : {}),
      }
    : session;

  const isDialogue = normalized.workspaceKind === 'dialogue' && !normalized.companion?.taskProjectDir;
  const dir = normalizeWorkingDir(sessionTaskProjectDirectory(normalized));

  if (
    !isDialogue
    && dir != null
    && !normalized.remoteHostId
    && !normalized.deviceLinkDeviceId
    && demotedFolders.size > 0
  ) {
    const folder = teammateFolderOfProjectPath(dir);
    if (folder && demotedFolders.has(folder)) return true;
  }

  if (prepared.matchesTags && !prepared.matchesTags(normalized)) return true;
  if (rules.hideAutomations && isAutomationHiddenSidebarSession(normalized)) return true;
  if (rules.hideIm && isImSidebarSession(normalized)) return true;
  if (rules.hideTaskCreated && isTaskCreatedHiddenByFilter(normalized, prepared.attention)) return true;
  if (rules.hideGroupChat && isGroupChatTaskSession(normalized, taskCreatorIndex)) return true;
  if (cutoff !== null && sessionActivityMs(normalized) < cutoff) return true;
  if (!matchesTaskCreators(normalized, rules.creators, taskCreatorIndex)) return true;
  if (vendorPredicate && !vendorPredicate(normalized)) return true;
  if (
    rules.pluginSources !== undefined
    && rules.pluginSources !== 'all'
    && !matchesPluginSessionSource(normalized, rules.pluginSources)
  ) {
    return true;
  }

  if (projectsSet !== null) {
    if (isDialogue) {
      if (!projectsSet.has(DIALOGUE_FILTER_KEY)) return true;
    } else {
      const isAutoPlaced = Boolean(
        normalized.companion?.taskProjectDir
        || (normalized.workspaceKind === 'project' && !!normalized.createdBySession?.sessionId)
        || normalized.source === 'scheduler'
        || normalized.source === 'plugin',
      );
      const isUnclassified =
        dir == null
        || (
          !isAutoPlaced
          && !isOrcaLeadSession(normalized)
          && normalized.userSendAt == null
          && (normalized._count?.messages ?? 0) === 0
        );
      if (isUnclassified) return true;
      if (!isTeammateProjectPath(dir)) {
        const normalizedProjectKey = projectIdentityKeyForSession(normalized);
        if (
          normalizedProjectKey == null
          || !projectFilterIncludes(projectsSet, normalizedProjectKey, localPlatform)
        ) {
          return true;
        }
      }
    }
  }

  if (rules.mode === 'inbox' && taskSnoozeUntil(normalized) > now) {
    return true;
  }

  return false;
}

export function createSidebarVisibilityMatcher(
  context: SidebarVisibilityContext,
): (session: Session) => boolean {
  const prepared = prepareSidebarVisibility(context);
  return (session) => isSessionHiddenWithPrepared(session, prepared);
}

export function isSessionHiddenBySidebarRules(
  session: Session,
  context: SidebarVisibilityContext,
): boolean {
  return isSessionHiddenWithPrepared(session, prepareSidebarVisibility(context));
}

export function collectSidebarHiddenSessionIds(
  sessions: readonly Session[],
  context: SidebarVisibilityContext,
): Set<string> {
  const isHidden = createSidebarVisibilityMatcher(context);
  const hidden = new Set<string>();
  for (const session of sessions) {
    if (isHidden(session)) {
      hidden.add(session.id);
    }
  }
  return hidden;
}
