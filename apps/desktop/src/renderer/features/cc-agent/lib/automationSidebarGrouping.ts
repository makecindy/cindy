import type { Session } from '@/lib/ccAgent.types';
import type { Schedule } from '@cindy/maker-scheduler';
import type { FailedScheduleRunSnapshot } from '../../scheduler/lib/failedScheduleDismissal';

import {
  getAutomationSessionDisplayTitle,
  isAutomationGeneratedSession,
} from './scheduledSessionGrouping';
import { normalizeWorkingDir } from './projectGrouping';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import { isTeammateTaskSession } from '../../../../shared/sessionSource';
import { sessionActivityMs } from './dateSessionGrouping';
import {
  getSessionListCollapseView,
  SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT,
} from './sessionListCollapse';

export interface AutomationScheduleSessionInfo {
  scheduleId: string;
  scheduleName: string;
  scheduleStatus?: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  unreadRunIds: string[];
  hasUnreadRun: boolean;
  canSwitchPluginEngine?: true;
  unreadFailedRunIds: string[];
  failedScheduleIds?: string[];
  hasFailedRun?: boolean;
  latestFailedRun?: FailedScheduleRunSnapshot;
  latestUnreadFailedRunId?: string;
  hasUnreadFailedRun: boolean;
}

export function unreadSuccessScheduleRunIds(
  info: Pick<AutomationScheduleSessionInfo, 'unreadRunIds' | 'unreadFailedRunIds'>,
): string[] {
  if (info.unreadFailedRunIds.length === 0) return info.unreadRunIds;
  const failed = new Set(info.unreadFailedRunIds);
  return info.unreadRunIds.filter((id) => !failed.has(id));
}

export interface AutomationSessionGroup {
  id: string;
  legacyId?: string;
  scheduleId?: string;
  scheduleStatus?: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  deviceLinkDeviceId?: string;
  teammateRoutine?: { botId: string; routineId: string };
  title: string;
  sessions: Session[];
  attentionSessionIds: string[];
}

export type SidebarSessionEntry =
  | { kind: 'session'; session: Session }
  | { kind: 'automation-group'; group: AutomationSessionGroup };

export function getEntryActivityMs(entry: SidebarSessionEntry): number {
  if (entry.kind === 'session') return sessionActivityMs(entry.session);
  return entry.group.sessions.reduce((max, s) => Math.max(max, sessionActivityMs(s)), 0);
}

export type AutomationScheduleAction =
  'run' | 'edit' | 'toggle-pause' | 'delete' | 'mark-read' | 'archive-all';

interface ScopedAutomationGroupKey {
  key: string;
  legacyKey?: string;
}

function fallbackAutomationGroupKey(session: Session): ScopedAutomationGroupKey {
  const workspace = session.workspaceKind ?? 'project';
  const dir = normalizeWorkingDir(session.projectDir ?? session.workingDir) ?? '__no_working_dir__';
  const title = getAutomationSessionDisplayTitle(session).trim() || session.id;
  return scopeAutomationGroupKey(`fallback:${workspace}:${dir}:${title}`, session);
}

function scopeAutomationGroupKey(key: string, session: Session): ScopedAutomationGroupKey {
  const deviceId = session.deviceLinkDeviceId?.trim();
  return deviceId ? { key: `${key}:device:${deviceId}`, legacyKey: key } : { key };
}

export function isTeammateRoutineSession(session: Session): boolean {
  return isTeammateTaskSession(session) && session.orcaRole !== 'worker' && session.companion?.role === 'routine';
}

export function isAutomationSidebarSession(session: Session): boolean {
  return isAutomationGeneratedSession(session) || isTeammateRoutineSession(session);
}

function teammateRoutineOf(session: Session): { botId: string; routineId: string } | null {
  if (!isTeammateRoutineSession(session)) return null;
  const companion = session.companion;
  if (!companion?.routineId) return null;
  return { botId: companion.id, routineId: companion.routineId };
}

export function getAutomationSidebarGroupInfo(
  session: Session,
  scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>,
): {
  key: string;
  legacyKey?: string;
  title: string;
  scheduleId?: string;
  scheduleStatus?: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  teammateRoutine?: { botId: string; routineId: string };
} | null {
  const teammateRoutine = teammateRoutineOf(session);
  if (teammateRoutine) {
    return {
      ...scopeAutomationGroupKey(
        `routine:${teammateRoutine.botId}:${teammateRoutine.routineId}`,
        session,
      ),
      title: session.title,
      teammateRoutine,
    };
  }
  if (!isAutomationGeneratedSession(session)) return null;

  const indexed = scheduleSessionIndex?.get(session.id);
  if (indexed) {
    const scopedKey = scopeAutomationGroupKey(`schedule:${indexed.scheduleId}`, session);
    return {
      ...scopedKey,
      scheduleId: indexed.scheduleId,
      scheduleStatus: indexed.scheduleStatus,
      scheduleSource: indexed.scheduleSource,
      nextFireAt: indexed.nextFireAt,
      workingDir: indexed.workingDir,
      projectConfigId: indexed.projectConfigId,
      title: indexed.scheduleName,
    };
  }

  const fallbackKey = fallbackAutomationGroupKey(session);
  return {
    ...fallbackKey,
    title: getAutomationSessionDisplayTitle(session),
  };
}

export function groupAutomationSidebarEntries(
  sessions: readonly Session[],
  options: {
    notifications: ReadonlySet<string>;
    scheduleSessionIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  },
): SidebarSessionEntry[] {
  const groups = new Map<string, AutomationSessionGroup>();
  const sessionGroupKey = new Map<string, string>();

  for (const session of sessions) {
    const groupInfo = getAutomationSidebarGroupInfo(session, options.scheduleSessionIndex);
    if (!groupInfo) continue;

    const existing = groups.get(groupInfo.key);
    if (existing) {
      existing.sessions.push(session);
      if (options.notifications.has(session.id)) existing.attentionSessionIds.push(session.id);
      if (existing.nextFireAt == null && groupInfo.nextFireAt != null) {
        existing.nextFireAt = groupInfo.nextFireAt;
      }
    } else {
      groups.set(groupInfo.key, {
        id: groupInfo.key,
        legacyId: groupInfo.legacyKey,
        scheduleId: groupInfo.scheduleId,
        scheduleStatus: groupInfo.scheduleStatus,
        scheduleSource: groupInfo.scheduleSource,
        nextFireAt: groupInfo.nextFireAt,
        workingDir: groupInfo.workingDir,
        projectConfigId: groupInfo.projectConfigId,
        ...(session.deviceLinkDeviceId ? { deviceLinkDeviceId: session.deviceLinkDeviceId } : {}),
        ...(groupInfo.teammateRoutine ? { teammateRoutine: groupInfo.teammateRoutine } : {}),
        title: groupInfo.title,
        sessions: [session],
        attentionSessionIds: options.notifications.has(session.id) ? [session.id] : [],
      });
    }
    sessionGroupKey.set(sessionRowKey(session), groupInfo.key);
  }

  const emittedGroups = new Set<string>();
  const entries: SidebarSessionEntry[] = [];

  for (const session of sessions) {
    const groupKey = sessionGroupKey.get(sessionRowKey(session));
    const group = groupKey ? groups.get(groupKey) : undefined;
    if (!group || group.sessions.length <= 1) {
      entries.push({ kind: 'session', session });
      continue;
    }
    if (emittedGroups.has(group.id)) continue;
    emittedGroups.add(group.id);
    entries.push({ kind: 'automation-group', group });
  }

  return entries;
}

export interface AutomationGroupChildView {
  visibleSessions: Session[];
  isOverflowing: boolean;
  totalCount: number;
  hiddenCount: number;
}

export interface AutomationGroupChildViewOptions {
  notifications: ReadonlySet<string>;
  runningSessionIds?: ReadonlySet<string>;
  showAll: boolean;
  headerSessionId?: string;
  activeSessionId?: string;
  frozenVisibleSessionIds?: readonly string[] | null;
  nowMs?: number;
  minVisibleCount?: number;
  collapsed?: boolean;
  collapsedAttentionSessionIds?: ReadonlySet<string>;
  foldExemptSessionIds?: ReadonlySet<string>;
}

export function getAutomationGroupChildView(
  group: AutomationSessionGroup,
  options: AutomationGroupChildViewOptions,
): AutomationGroupChildView {
  const allRuns = group.sessions;
  const withoutOverflow = (visibleSessions: Session[]): AutomationGroupChildView => ({
    visibleSessions,
    isOverflowing: false,
    totalCount: allRuns.length,
    hiddenCount: 0,
  });

  if (options.collapsed) {
    const attentionIds = options.collapsedAttentionSessionIds;
    const visibleSessions = attentionIds?.size
      ? allRuns.filter((session) => session.id !== options.headerSessionId && attentionIds.has(session.id))
      : [];
    return {
      visibleSessions,
      isOverflowing: false,
      totalCount: visibleSessions.length,
      hiddenCount: 0,
    };
  }

  if (options.showAll) return withoutOverflow(allRuns);

  if (options.frozenVisibleSessionIds) {
    const byId = new Map(allRuns.map((session) => [session.id, session]));
    const frozenSessions = options.frozenVisibleSessionIds
      .map((sessionId) => byId.get(sessionId))
      .filter((session): session is Session => Boolean(session));
    const visibleIds = new Set(frozenSessions.map((session) => session.id));
    const visibleSessions = [
      ...frozenSessions,
      ...allRuns.filter((session) => !visibleIds.has(session.id) &&
        (options.notifications.has(session.id) ||
          options.runningSessionIds?.has(session.id) ||
          options.foldExemptSessionIds?.has(session.id))),
    ];
    const hiddenCount = allRuns.length - visibleSessions.length;
    return { visibleSessions, isOverflowing: hiddenCount > 0, totalCount: allRuns.length, hiddenCount };
  }

  const view = getSessionListCollapseView({
    entries: allRuns,
    minVisibleCount: options.minVisibleCount ?? SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT,
    showAll: false,
    disableCollapse: false,
    isFiltering: false,
    nowMs: options.nowMs,
    getActivityMs: sessionActivityMs,
    isActiveEntry: (session) => session.id === options.activeSessionId,
    hasAttentionEntry: (session) =>
      options.notifications.has(session.id) ||
      (options.runningSessionIds?.has(session.id) ?? false) ||
      (options.foldExemptSessionIds?.has(session.id) ?? false),
  });
  return {
    visibleSessions: [...view.visibleEntries],
    isOverflowing: view.isOverflowing,
    totalCount: allRuns.length,
    hiddenCount: view.hiddenCount,
  };
}

export function getVisibleAutomationGroupSessions(
  group: AutomationSessionGroup,
  options: AutomationGroupChildViewOptions,
): Session[] {
  return getAutomationGroupChildView(group, options).visibleSessions;
}

export function getAutomationGroupLatestSession(
  group: AutomationSessionGroup,
): Session | undefined {
  let latest: Session | undefined;
  let latestMs = -Infinity;
  for (const session of group.sessions) {
    const ms = sessionActivityMs(session);
    if (ms > latestMs) {
      latestMs = ms;
      latest = session;
    }
  }
  return latest;
}

export function getAutomationGroupPrimarySession(
  group: AutomationSessionGroup,
  notifications: ReadonlySet<string>,
  options: {
    runningSessionIds?: ReadonlySet<string>;
    preferredSessionId?: string | null;
  } = {},
): Session | undefined {
  const { runningSessionIds, preferredSessionId } = options;
  if (runningSessionIds) {
    const running = group.sessions.find((session) => runningSessionIds.has(session.id));
    if (running) return running;
  }
  if (preferredSessionId) {
    const preferred = group.sessions.find((session) => session.id === preferredSessionId);
    if (preferred) return preferred;
  }
  const attentionSessions = group.sessions.filter((session) => notifications.has(session.id));
  return attentionSessions[0] ?? group.sessions[0];
}
