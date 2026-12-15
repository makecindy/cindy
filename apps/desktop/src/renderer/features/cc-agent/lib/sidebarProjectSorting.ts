import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import type { Session } from '@/lib/ccAgent.types';

import type { FilterProjectOrder, FilterSortBy } from '../hooks/helpers/sidebarFilterCore';
import type { AutomationScheduleSessionInfo } from './automationSidebarGrouping';
import {
  compareSessionGroupsByPriority,
  sessionRecencyMs,
  sortProjectSessionsForMainList,
  sortSessionsForMainList,
  type MainListPriorityContext,
} from './mainListModel';
import { normalizeManualProjectOrder } from '../hooks/helpers/sidebarFilterCore';
import { sessionActivityMs, sessionCreatedMs } from './dateSessionGrouping';
import { projectKeyComparisonKey, withProjectSessions, type ProjectNode } from './projectGrouping';

function projectLatestActivityMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function hasRunningRecencyBoost(
  sessions: readonly Session[],
  priorityContext: MainListPriorityContext | undefined,
): boolean {
  if (!priorityContext?.runningActivityAtByRow?.size) return false;
  return sessions.some((session) => sessionRecencyMs(session, priorityContext) > sessionActivityMs(session));
}

export function sortSessionsForSidebar(
  sessions: readonly Session[],
  sortBy: FilterSortBy,
  priorityContext?: MainListPriorityContext,
): Session[] {
  if (sessions.length < 2) return sessions.slice();
  if (
    sortBy === 'created' ||
    (sortBy === 'priority' && priorityContext) ||
    (sortBy === 'recency' && hasRunningRecencyBoost(sessions, priorityContext))
  ) {
    return sortSessionsForMainList(sessions, sortBy, priorityContext);
  }
  return sessions.slice();
}

export function sortProjectsForSidebar(
  projects: readonly ProjectNode[],
  sortBy: FilterSortBy,
  manualProjectOrder: readonly string[],
  projectOrder: FilterProjectOrder = 'activity',
  localPlatform: ProjectKeyComparisonScope = '',
  priorityContext?: MainListPriorityContext,
  manualSessionOrders?: Readonly<Record<string, readonly string[]>>,
  scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>,
): ProjectNode[] {
  const manualOrderFor = (projectKey: string): readonly string[] | undefined => {
    if (!manualSessionOrders) return undefined;
    const identity = projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey;
    for (const [key, order] of Object.entries(manualSessionOrders)) {
      if ((projectKeyComparisonKey(key, localPlatform) ?? key) === identity) return order;
    }
    return undefined;
  };
  const withSortedSessions = projects.map((project) =>
    withProjectSessions(
      project,
      sortBy === 'manual'
        ? sortProjectSessionsForMainList(
            project.sessions,
            'manual',
            manualOrderFor(project.projectKey),
            priorityContext,
            scheduleSessionIndex,
          )
        : sortSessionsForSidebar(project.sessions, sortBy, priorityContext),
    ),
  );

  if (withSortedSessions.length < 2) return withSortedSessions;
  if (projectOrder === 'custom') {
    const normalizedOrder = normalizeManualProjectOrder(
      manualProjectOrder,
      projects.map((project) => project.projectKey),
      localPlatform,
    );
    const rank = new Map(
      normalizedOrder.map((key, index) => [
        projectKeyComparisonKey(key, localPlatform) ?? key,
        index,
      ]),
    );
    return withSortedSessions.sort(
      (a, b) =>
        (rank.get(projectKeyComparisonKey(a.projectKey, localPlatform) ?? a.projectKey) ??
          Number.MAX_SAFE_INTEGER) -
        (rank.get(projectKeyComparisonKey(b.projectKey, localPlatform) ?? b.projectKey) ??
          Number.MAX_SAFE_INTEGER),
    );
  }

  if (sortBy === 'created') {
    return withSortedSessions
      .map((project) => {
        const first = project.sessions[0];
        return {
          project,
          createdAt: first ? Math.max(0, sessionCreatedMs(first)) : 0,
          firstId: first?.id ?? '',
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt || a.firstId.localeCompare(b.firstId))
      .map(({ project }) => project);
  }

  if (sortBy === 'priority' && priorityContext) {
    return withSortedSessions.sort((a, b) =>
      compareSessionGroupsByPriority(a.sessions, b.sessions, priorityContext),
    );
  }

  if (
    (sortBy === 'recency' || sortBy === 'manual') &&
    priorityContext &&
    withSortedSessions.some((project) => hasRunningRecencyBoost(project.sessions, priorityContext))
  ) {
    return withSortedSessions
      .map((project, index) => ({
        project,
        index,
        recencyMs: project.sessions.reduce(
          (max, session) => Math.max(max, sessionRecencyMs(session, priorityContext)),
          projectLatestActivityMs(project.latestActivityAt),
        ),
      }))
      .sort((a, b) => b.recencyMs - a.recencyMs || a.index - b.index)
      .map(({ project }) => project);
  }

  return withSortedSessions;
}
