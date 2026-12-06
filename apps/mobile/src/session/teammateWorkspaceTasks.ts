/**
 * Mobile partner workspace task classification & Inbox grouping (mirrors desktop useBotWorkspaceData).
 *
 * Reuses Cindy's shared Inbox 待处理 / 进行中 / 已处理 rules (`taskInboxSection` + `isTeammateOwnInboxTask`)
 * so active partner tasks (error / awaiting / running / unread-done / unhandled user-project tasks)
 * fold cleanly under their owning partner in both List Mode and Avatar Mode, while settled tasks
 * automatically recede to the partner's「近况」sheet without manual archiving.
 */
import {
  isTeammateOwnInboxTask,
  taskInboxSection,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import { aggregateTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import type { MobileHomePresentation } from '@cindy/maker-shared/mobile-home';
import { isTeammateTask, taskTeammateId, taskTeammateKey } from './teammateTaskSource';
import type { RemoteSession } from './types';

export type MobileTeammateTaskStatus = 'error' | 'awaiting' | 'running' | 'done';
export type MobileTeammateTaskBucket = 'needsYou' | 'inProgress' | 'done';

export interface MobileTeammateTaskItem {
  session: RemoteSession;
  status: MobileTeammateTaskStatus;
  bucket: MobileTeammateTaskBucket;
  unreadDone: boolean;
  activityAtMs: number;
  inboxSection: TaskInboxSection | null;
}

export interface MobileTeammateTasksSummary {
  needsYou: MobileTeammateTaskItem[];
  inProgress: MobileTeammateTaskItem[];
  done: MobileTeammateTaskItem[];
  /** Active Inbox tasks surfaced under the partner in Home List Mode & Avatar Mode. */
  sidebarTasks: MobileTeammateTaskItem[];
  allTasks: MobileTeammateTaskItem[];
  needsYouCount: number;
  inProgressCount: number;
  unreadDoneCount: number;
}

export interface MobileTeammateTaskSignals {
  runningSessionIds: ReadonlySet<string>;
  getLiveActivity(sessionId: string, deviceId?: string): RemoteSessionLiveActivity | null;
  hasPendingInteraction?(sessionId: string): boolean;
}

export function mobileSessionIdentityKey(session: Pick<RemoteSession, 'id' | 'deviceLinkDeviceId'>): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
}

function activityTimestampMs(session: RemoteSession): number {
  const iso = getSessionListActivityAt(session);
  const parsed = iso ? Date.parse(iso) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  const fallback = Date.parse(session.updatedAt ?? session.createdAt ?? '');
  return Number.isFinite(fallback) ? fallback : 0;
}

export function classifyMobileTeammateTasks(
  sessions: readonly RemoteSession[],
  signals: MobileTeammateTaskSignals,
  nowMs: number,
): MobileTeammateTasksSummary {
  const needsYou: MobileTeammateTaskItem[] = [];
  const inProgress: MobileTeammateTaskItem[] = [];
  const done: MobileTeammateTaskItem[] = [];

  for (const session of sessions) {
    if (session.status === 'deleted' || session.orcaRole === 'worker') continue;
    const activity = signals.getLiveActivity(session.id, session.deviceLinkDeviceId);
    const hasPending = signals.hasPendingInteraction?.(session.id) === true;
    const hasError =
      activity?.phase === 'error' || Boolean(session.interruptedTurnStartedAt);
    const isAwaiting =
      !hasError && (activity?.phase === 'needs-interaction' || hasPending);
    const isRunning =
      !hasError && !isAwaiting && (signals.runningSessionIds.has(session.id) || activity?.phase === 'running');
    const unreadDone =
      !hasError && !isAwaiting && !isRunning && activity?.phase === 'completed' && activity.attention === true;

    let status: MobileTeammateTaskStatus;
    let bucket: MobileTeammateTaskBucket;
    if (hasError) {
      status = 'error';
      bucket = 'needsYou';
    } else if (isAwaiting) {
      status = 'awaiting';
      bucket = 'needsYou';
    } else if (isRunning) {
      status = 'running';
      bucket = 'inProgress';
    } else {
      status = 'done';
      bucket = 'done';
    }

    const inboxSection = taskInboxSection(
      session,
      {
        waiting: status === 'error' || status === 'awaiting',
        running: status === 'running',
        unread: unreadDone,
        teammate: isTeammateOwnInboxTask(session),
      },
      nowMs,
    );

    const item: MobileTeammateTaskItem = {
      session,
      status,
      bucket,
      unreadDone,
      activityAtMs: activityTimestampMs(session),
      inboxSection,
    };

    if (bucket === 'needsYou') needsYou.push(item);
    else if (bucket === 'inProgress') inProgress.push(item);
    else done.push(item);
  }

  needsYou.sort(
    (a, b) =>
      (a.status === 'error' ? 0 : 1) - (b.status === 'error' ? 0 : 1) ||
      b.activityAtMs - a.activityAtMs ||
      a.session.id.localeCompare(b.session.id),
  );
  inProgress.sort(
    (a, b) => b.activityAtMs - a.activityAtMs || a.session.id.localeCompare(b.session.id),
  );
  done.sort(
    (a, b) =>
      (a.unreadDone ? 0 : 1) - (b.unreadDone ? 0 : 1) ||
      b.activityAtMs - a.activityAtMs ||
      a.session.id.localeCompare(b.session.id),
  );

  const allTasks = [...needsYou, ...inProgress, ...done];
  const sidebarTasks = allTasks.filter(
    (item) =>
      item.inboxSection === 'inbox' ||
      item.inboxSection === 'working' ||
      item.unreadDone,
  );

  return {
    needsYou,
    inProgress,
    done,
    sidebarTasks,
    allTasks,
    needsYouCount: needsYou.length,
    inProgressCount: inProgress.length,
    unreadDoneCount: done.filter((item) => item.unreadDone).length,
  };
}

export interface MobileHomeTeammateTasksGrouping {
  /** Keyed by `taskTeammateKey(botId, deviceId, cloudIds, cindyIds)`. */
  byTeammateKey: ReadonlyMap<string, MobileTeammateTasksSummary>;
  /**
   * Session keys (`${deviceId}:${sessionId}`) claimed by a visible teammate in the top
   *「伙伴」section so the lower task list avoids showing duplicate copies.
   * Explicitly pinned tasks are never claimed so Pinned remains untouched.
   */
  claimedSessionKeys: ReadonlySet<string>;
}

/**
 * Group home sessions under their visible owning teammates using the same `taskTeammateKey`
 * identity rules as Home filtering and CompanionGlanceSheet.
 */
export function groupHomeTeammateTasks(input: {
  sessions: readonly RemoteSession[];
  teammates: readonly HostedRemoteCollectionItem[];
  cloudIds: ReadonlySet<string>;
  cindyIds: ReadonlySet<string>;
  signals: MobileTeammateTaskSignals;
  nowMs: number;
}): MobileHomeTeammateTasksGrouping {
  const { sessions, teammates, cloudIds, cindyIds, signals, nowMs } = input;
  const visibleKeys = new Set<string>();
  const mainSessionKeys = new Set<string>();

  for (const row of teammates) {
    if (row.item.ref.kind !== 'bot') continue;
    visibleKeys.add(taskTeammateKey(row.item.ref.id, row.host.deviceId, cloudIds, cindyIds));
    const conv = row.item.links.find(
      (link) => link.rel === 'conversation' && link.target.kind === 'session',
    )?.target;
    if (conv?.kind === 'session') {
      mainSessionKeys.add(`${row.host.deviceId}:${conv.sessionId}`);
    }
  }

  if (visibleKeys.size === 0) {
    return { byTeammateKey: new Map(), claimedSessionKeys: new Set() };
  }

  const sessionsByKey = new Map<string, RemoteSession[]>();
  for (const session of sessions) {
    if (session.status === 'deleted' || session.orcaRole === 'worker') continue;
    if (mainSessionKeys.has(mobileSessionIdentityKey(session))) continue;
    const creatorId =
      taskTeammateId(session) ?? (isTeammateTask(session) ? session.companion?.id : undefined);
    if (!creatorId) continue;
    const key = taskTeammateKey(creatorId, session.deviceLinkDeviceId ?? '', cloudIds, cindyIds);
    if (!visibleKeys.has(key)) continue;
    const bucket = sessionsByKey.get(key);
    if (bucket) bucket.push(session);
    else sessionsByKey.set(key, [session]);
  }

  const byTeammateKey = new Map<string, MobileTeammateTasksSummary>();
  const claimedSessionKeys = new Set<string>();

  for (const [key, list] of sessionsByKey) {
    const summary = classifyMobileTeammateTasks(list, signals, nowMs);
    byTeammateKey.set(key, summary);
    for (const item of summary.sidebarTasks) {
      if (!item.session.pinnedAt) {
        claimedSessionKeys.add(mobileSessionIdentityKey(item.session));
      }
    }
  }

  return { byTeammateKey, claimedSessionKeys };
}

/** Bubble active partner task statuses up to the partner's row / circular avatar status dot. */
export function mergeMobileTeammateStatus(
  base: TeammateStatus,
  summary?: MobileTeammateTasksSummary,
): TeammateStatus {
  if (!summary || summary.sidebarTasks.length === 0) return base;
  const statuses: TeammateStatus[] = [];
  if (summary.needsYou.some((item) => item.status === 'error')) statuses.push('error');
  if (summary.needsYou.some((item) => item.status === 'awaiting')) statuses.push('awaiting');
  if (summary.inProgressCount > 0) statuses.push('running');
  if (summary.unreadDoneCount > 0) statuses.push('done');
  if (statuses.length === 0) return base;
  return aggregateTeammateStatus([base, ...statuses]);
}

/**
 * Omit teammate-claimed active tasks from the lower Home task list while the top「伙伴」section
 * is visible, so tasks live cleanly under their partner without duplicate rows.
 */
export function omitClaimedTeammateTasks(
  home: MobileHomePresentation,
  claimedSessionKeys: ReadonlySet<string>,
): MobileHomePresentation {
  if (claimedSessionKeys.size === 0) return home;
  const keep = (session: RemoteSession) =>
    Boolean(session.pinnedAt) || !claimedSessionKeys.has(mobileSessionIdentityKey(session));

  const chats = home.chats.filter((item) => keep(item.session as RemoteSession));
  const projects = home.projects
    .map((project) => {
      const filteredSessions = project.sessions.filter((item) =>
        keep(item.session as RemoteSession),
      );
      if (filteredSessions.length === project.sessions.length) return project;
      return { ...project, sessions: filteredSessions };
    })
    .filter((project) => project.sessions.length > 0);

  if (chats.length === home.chats.length && projects.length === home.projects.length) {
    let unchanged = true;
    for (let i = 0; i < projects.length; i += 1) {
      if (projects[i] !== home.projects[i]) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return home;
  }

  return {
    ...home,
    chats,
    projects,
  };
}
