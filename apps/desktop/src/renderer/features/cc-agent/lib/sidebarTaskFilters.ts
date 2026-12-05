import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { isAutomationHiddenSidebarSession, isImSidebarSession } from '@cindy/maker-shared/session-list';
import {
  isTeammateProjectPath,
  teammateFolderName,
  teammateFolderOfProjectPath,
} from '@cindy/maker-shared/teammate-project';
import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { matchesSidebarTeammateFilter } from '@/features/bots/botFollowScopes';
import type { TaskListMode } from '@/hooks/useTaskListMode';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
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
import type { AutomationScheduleSessionInfo } from './automationSidebarGrouping';
import { sessionActivityMs } from './dateSessionGrouping';
import { normalizeWorkingDir, projectIdentityKeyForSession } from './projectGrouping';
import {
  buildProjectKeyComparisonSet,
  projectKeyComparisonSetHas,
} from './sidebarProjectVisibility';

type ScheduleIndex = ReadonlyMap<string, Pick<AutomationScheduleSessionInfo, 'hasActiveFollowUp' | 'latestRunAt'>>;

type TaskContentFilters = Pick<UseSidebarFilterReturn, 'lastActivity' | 'creators' | 'hideAutomations'> & {
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  remoteScheduleIndex?: ScheduleIndex;
};

export interface SidebarDisplayFilterRules {
  mode: TaskListMode;
  hideAutomations: boolean;
  hideIm?: boolean;
  hideTaskCreated: boolean;
  creators: FilterCreators;
  projects: FilterProjects;
  vendor: FilterVendor;
  lastActivity: FilterLastActivity;
}

export interface SidebarVisibilityContext {
  rules: SidebarDisplayFilterRules;
  hiddenProjectKeys: ReadonlySet<string>;
  pinnedProjectKeys: ReadonlySet<string>;
  taskCreatorIndex: ReadonlyMap<string, ReadonlySet<string>>;
  teammatesElsewhere?: readonly string[];
  remoteScheduleIndex?: ScheduleIndex;
  localPlatform: string;
  now?: number;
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

function isAutomationHidden(session: Session, remoteScheduleIndex?: ScheduleIndex): boolean {
  const followUp = session.deviceLinkDeviceId && session.lastUserTurnFromAutomation === undefined
    ? remoteScheduleIndex?.get(session.id)
    : undefined;
  return isAutomationHiddenSidebarSession(session, followUp && {
    hasActiveFollowUp: followUp.hasActiveFollowUp,
    latestRunAt: followUp.latestRunAt ?? 0,
  });
}

/** Both modes narrow individual tasks before grouping. Pinned rows use their own unfiltered catalogue. */
export function filterSidebarTasks(
  sessions: Session[],
  { hideAutomations, hideIm = false, hideTaskCreated = false, creators, lastActivity, remoteScheduleIndex }: TaskContentFilters,
  creatorIndex: ReadonlyMap<string, ReadonlySet<string>>,
  now = Date.now(),
): Session[] {
  const cutoff = cutoffForLastActivity(lastActivity, now);
  if (!hideAutomations && !hideIm && !hideTaskCreated && creators === 'all' && cutoff === null) return sessions;
  return sessions.filter(session =>
    (!hideAutomations || !isAutomationHidden(session, remoteScheduleIndex))
    && (!hideIm || !isImSidebarSession(session))
    && (!hideTaskCreated || !session.createdBySession)
    && (cutoff === null || sessionActivityMs(session) >= cutoff)
    && matchesSidebarTeammateFilter(session, creators, creatorIndex));
}

interface PreparedSidebarVisibility {
  rules: SidebarDisplayFilterRules;
  now: number;
  cutoff: number | null;
  vendorPredicate: ReturnType<typeof harnessFilterPredicate>;
  projectsSet: Set<string> | null;
  hiddenProjectComparisonKeys: Set<string>;
  pinnedProjectComparisonKeys: Set<string>;
  demotedFolders: Set<string>;
  taskCreatorIndex: ReadonlyMap<string, ReadonlySet<string>>;
  remoteScheduleIndex?: ScheduleIndex;
  localPlatform: string;
}

function prepareSidebarVisibility(context: SidebarVisibilityContext): PreparedSidebarVisibility {
  const now = context.now ?? Date.now();
  return {
    rules: context.rules,
    now,
    cutoff: cutoffForLastActivity(context.rules.lastActivity, now),
    vendorPredicate: harnessFilterPredicate(context.rules.vendor),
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
    remoteScheduleIndex: context.remoteScheduleIndex,
    localPlatform: context.localPlatform,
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

  // 置顶会话与未被隐藏的置顶项目在侧栏置顶区常驻，不受筛选/隐藏条件排除。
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

  // 从侧栏移除的项目下的任务按对话呈现（同 sidebarSessionsWithHiddenProjectsAsDialogues）。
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

  // 主力电脑已迁往其它设备的伙伴，其本机项目目录在侧栏隐藏（同 withoutTeammateProjectsElsewhere）。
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

  if (rules.hideAutomations && isAutomationHidden(normalized, prepared.remoteScheduleIndex)) return true;
  if (rules.hideIm && isImSidebarSession(normalized)) return true;
  if (rules.hideTaskCreated && Boolean(normalized.createdBySession)) return true;
  if (cutoff !== null && sessionActivityMs(normalized) < cutoff) return true;
  if (!matchesSidebarTeammateFilter(normalized, rules.creators, taskCreatorIndex)) return true;
  if (vendorPredicate && !vendorPredicate(normalized)) return true;

  if (projectsSet !== null) {
    if (isDialogue) {
      if (!projectsSet.has(DIALOGUE_FILTER_KEY)) return true;
    } else {
      const isAutoPlaced = Boolean(
        normalized.companion?.taskProjectDir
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

/**
 * 判断一条任务在当前左侧任务栏（任务列表 / 收件箱）的隐藏与筛选规则下是否不展示。
 * 与 CCAgentSidebarUpper.tsx 的内容过滤、置顶豁免、隐藏项目转对话与项目/Harness/伙伴筛选同口径。
 */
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
