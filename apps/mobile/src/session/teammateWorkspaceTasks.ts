/**
 * Mobile partner workspace task classification & Inbox grouping.
 *
 * Delegates status priority & Inbox 待处理 / 进行中 / 已处理 rules directly to the shared
 * `@cindy/maker-shared/partner-workspace-tasks` module so Desktop and Mobile stay 100% aligned:
 * - Active partner tasks fold cleanly under their owning partner in List Mode & Avatar Mode.
 * - Archived / snoozed / settled tasks recede to「近况」and never inflate attention dots or headers.
 * - Cross-device delegated tasks resolve to their owning partner's host device when available.
 */
import type { TaskInboxSection } from '@cindy/maker-shared/live-task-priority';
import {
  classifyPartnerTaskList,
  partnerSessionIdentityKey,
  type ClassifiedPartnerTask,
  type PartnerTaskBucket,
  type PartnerTaskStatus,
  type PartnerTasksSummary,
} from '@cindy/maker-shared/partner-workspace-tasks';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { aggregateTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import type { MobileHomePresentation } from '@cindy/maker-shared/mobile-home';
import { isTeammateTask, taskTeammateId, taskTeammateKey } from './teammateTaskSource';
import type { RemoteSession } from './types';

export type MobileTeammateTaskStatus = PartnerTaskStatus;
export type MobileTeammateTaskBucket = PartnerTaskBucket;
export type MobileTeammateTaskItem = ClassifiedPartnerTask<RemoteSession>;
export type MobileTeammateTasksSummary = PartnerTasksSummary<RemoteSession>;

export interface MobileTeammateTaskSignals {
  runningSessionIds: ReadonlySet<string>;
  getLiveActivity(sessionId: string, deviceId?: string): RemoteSessionLiveActivity | null;
  hasPendingInteraction?(sessionId: string): boolean;
  /** Optional host online predicate so stale remote running snapshots on offline machines decay. */
  isDeviceOnline?(deviceId: string): boolean;
  /** Optional Inbox context signals matching main Home/Inbox rules. */
  isFollowing?(session: RemoteSession): boolean;
  isQuietRun?(session: RemoteSession): boolean;
  isProjectMuted?(session: RemoteSession): boolean;
}

export function mobileSessionIdentityKey(
  session: Pick<RemoteSession, 'id' | 'deviceLinkDeviceId'>,
): string {
  return partnerSessionIdentityKey(session);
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
  options?: { historyLimit?: number },
): MobileTeammateTasksSummary {
  const entries = sessions.map((session) => {
    const deviceId = session.deviceLinkDeviceId ?? undefined;
    const deviceOnline =
      !deviceId || !signals.isDeviceOnline || signals.isDeviceOnline(deviceId);
    const activity = signals.getLiveActivity(session.id, deviceId);
    const hasPending =
      activity?.phase === 'needs-interaction' ||
      signals.hasPendingInteraction?.(session.id) === true;
    const hasError = activity?.phase === 'error';
    const isRunning =
      deviceOnline &&
      (signals.runningSessionIds.has(session.id) || activity?.phase === 'running');
    const hasUnreadCompletion =
      activity?.phase === 'completed' && activity.attention === true;

    return {
      session,
      activityAtMs: activityTimestampMs(session),
      signals: {
        hasPendingInteraction: hasPending,
        hasError,
        isRunning,
        hasUnreadCompletion,
        following: signals.isFollowing?.(session),
        quietRun: signals.isQuietRun?.(session),
        projectMuted: signals.isProjectMuted?.(session),
        turnInboxPolicy: activity?.turnInboxPolicy,
      },
    };
  });

  return classifyPartnerTaskList(entries, nowMs, options);
}

export interface MobileHomeTeammateTasksGrouping {
  /** Active/classified task summary keyed by `taskTeammateKey`. */
  byTeammateKey: ReadonlyMap<string, MobileTeammateTasksSummary>;
  /**
   * Unpinned active session identity keys (`${deviceId}:${sessionId}`) attributed to visible teammates.
   * Callers should filter by which teammates are actually expanded/reachable on screen.
   */
  claimedSessionKeys: ReadonlySet<string>;
}

/**
 * Build a reusable teammate-key resolver shared between `groupHomeTeammateTasks` and Home's
 *「筛选 → 伙伴」filter so both cover all four attribution sources identically:
 * 1. Explicit teammate lane (`isTeammateTask` -> `companion.id`)
 * 2. Task running inside a teammate's own project folder (`teammateFolderOfProjectPath`)
 * 3. `rel === 'following'` links advertised on the `teammates` remote collection (modern V2 `send_to_session`)
 * 4. `taskTeammate.id` / `createdBySession.botId` (honoring `createdBySession.deviceId` for cross-device delegation)
 */
export function createMobileTeammateKeyResolver(input: {
  teammates: readonly HostedRemoteCollectionItem[];
  cloudIds: ReadonlySet<string>;
  cindyIds: ReadonlySet<string>;
}) {
  const { teammates, cloudIds, cindyIds } = input;
  const visibleKeys = new Set<string>();
  const mainSessionKeys = new Set<string>();
  const folderToKey = new Map<string, string>();
  const followingToKey = new Map<string, string>();
  const anyDeviceFollowingToKey = new Map<string, string>();
  const keysByBotId = new Map<string, Set<string>>();

  for (const row of teammates) {
    if (row.item.ref.kind !== 'bot') continue;
    const botId = row.item.ref.id;
    const tmKey = taskTeammateKey(botId, row.host.deviceId, cloudIds, cindyIds);
    visibleKeys.add(tmKey);
    folderToKey.set(JSON.stringify([row.host.deviceId, teammateFolderName(botId)]), tmKey);
    const idKeys = keysByBotId.get(botId) ?? new Set<string>();
    idKeys.add(tmKey);
    keysByBotId.set(botId, idKeys);
    for (const link of row.item.links) {
      if (link.rel === 'conversation' && link.target.kind === 'session') {
        mainSessionKeys.add(`${row.host.deviceId}:${link.target.sessionId}`);
      } else if (link.rel === 'following' && link.target.kind === 'session' && link.target.sessionId) {
        followingToKey.set(JSON.stringify([row.host.deviceId, link.target.sessionId]), tmKey);
        if (!anyDeviceFollowingToKey.has(link.target.sessionId)) {
          anyDeviceFollowingToKey.set(link.target.sessionId, tmKey);
        }
      }
    }
  }

  const resolveKey = (session: RemoteSession): string | undefined => {
    const taskDeviceId = session.deviceLinkDeviceId ?? '';
    if (isTeammateTask(session) && session.companion?.id) {
      const key = taskTeammateKey(session.companion.id, taskDeviceId, cloudIds, cindyIds);
      if (visibleKeys.has(key)) return key;
    }
    const folder = teammateFolderOfProjectPath(sessionProjectDirectory(session));
    if (folder !== null) {
      const folderKey = folderToKey.get(JSON.stringify([taskDeviceId, folder]));
      if (folderKey && visibleKeys.has(folderKey)) return folderKey;
    }
    const followedKey =
      followingToKey.get(JSON.stringify([taskDeviceId, session.id])) ??
      anyDeviceFollowingToKey.get(session.id);
    if (followedKey && visibleKeys.has(followedKey)) return followedKey;

    const creatorId = taskTeammateId(session);
    if (!creatorId) return undefined;
    // Prefer the originating partner's computer on cross-device delegations before falling back
    // to the task's execution computer (and finally an unambiguous botId match).
    const ownerDeviceId = session.createdBySession?.deviceId ?? taskDeviceId;
    const ownerKey = taskTeammateKey(creatorId, ownerDeviceId, cloudIds, cindyIds);
    if (visibleKeys.has(ownerKey)) return ownerKey;
    if (ownerDeviceId !== taskDeviceId) {
      const taskKey = taskTeammateKey(creatorId, taskDeviceId, cloudIds, cindyIds);
      if (visibleKeys.has(taskKey)) return taskKey;
    }
    const matchingKeys = keysByBotId.get(creatorId);
    if (matchingKeys && matchingKeys.size === 1) {
      return [...matchingKeys][0];
    }
    return undefined;
  };

  return { visibleKeys, mainSessionKeys, resolveKey };
}

/**
 * Group home sessions under their visible owning teammates using the same attribution rules
 * as Desktop (`botFollowScopes`) and Home filtering.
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
  const { visibleKeys, mainSessionKeys, resolveKey } = createMobileTeammateKeyResolver({
    teammates,
    cloudIds,
    cindyIds,
  });

  if (visibleKeys.size === 0) {
    return { byTeammateKey: new Map(), claimedSessionKeys: new Set() };
  }

  const sessionsByKey = new Map<string, RemoteSession[]>();
  for (const session of sessions) {
    if (session.status === 'deleted' || session.orcaRole === 'worker') continue;
    if (mainSessionKeys.has(mobileSessionIdentityKey(session))) continue;
    const key = resolveKey(session);
    if (!key) continue;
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
  if (summary.errorCount > 0) statuses.push('error');
  if (summary.awaitingCount > 0) statuses.push('awaiting');
  if (summary.workingCount > 0) statuses.push('running');
  if (summary.unreadDoneCount > 0) statuses.push('done');
  if (statuses.length === 0) return base;
  return aggregateTeammateStatus([base, ...statuses]);
}

/**
 * Omit teammate-claimed active tasks from the lower Home task list while the top「伙伴」section
 * is showing them, recomputing project & overview counts so headers and "View all N" stay exact.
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
      const pendingInteractionCount = filteredSessions.reduce(
        (sum, item) => sum + (item.pendingInteractionCount ?? 0),
        0,
      );
      return {
        ...project,
        sessions: filteredSessions,
        sessionCount: filteredSessions.length,
        pendingInteractionCount,
      };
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

  const projectSessionCount = projects.reduce((sum, project) => sum + project.sessions.length, 0);
  const remainingWaiting =
    chats.filter((item) => (item.pendingInteractionCount ?? 0) > 0).length +
    projects.reduce(
      (sum, project) =>
        sum + project.sessions.filter((item) => (item.pendingInteractionCount ?? 0) > 0).length,
      0,
    ) +
    home.pinned.filter((item) => (item.pendingInteractionCount ?? 0) > 0).length;

  return {
    ...home,
    chats,
    projects,
    overview: home.overview
      ? {
          ...home.overview,
          chats: chats.length,
          projects: projects.length,
          all: home.pinned.length + chats.length + projectSessionCount,
          waiting: remainingWaiting,
        }
      : home.overview,
  };
}

export type { TaskInboxSection };
