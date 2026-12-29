import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { BOT_GROUP_ASSISTANT_SESSION_LINK_REL, BOT_GROUP_REMOTE_RESOURCE_KIND } from '@cindy/maker-shared/botGroupChat';
import type { AutoRunTiming, TaskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { isSessionProjectNotificationsMuted, type ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { getActiveOrcaWorkersForLead, indexActiveOrcaWorkersByLead, orcaLeadSessionKey } from '@cindy/maker-shared/orca-team';
import {
  classifyPartnerTaskList,
  partnerSessionIdentityKey,
  type ClassifiedPartnerTask,
  type PartnerTaskBucket,
  type PartnerTaskStatus,
  type PartnerTasksSummary,
} from '@cindy/maker-shared/partner-workspace-tasks';
import { getSessionInboxActivityAt } from '@cindy/maker-shared/session-activity';
import { isGroupChatSidebarSession, type RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import type { MobileHomePresentation } from '@cindy/maker-shared/mobile-home';
import { useStableValue } from '@/utils/useStableValue';
import { mapContentEqual, sameArrayIdentity } from '@/utils/valueEquality';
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
  isDeviceOnline?(deviceId: string): boolean;
  isFollowing?(session: RemoteSession): boolean;
  getAutoRuns?(session: RemoteSession): readonly AutoRunTiming[] | undefined;
  isQuietRun?(session: RemoteSession): boolean;
  inboxContext?: MobileTaskInboxContext;
}

export function collectMobileOrcaLeadFollowingKeys(
  sessions: readonly RemoteSession[],
  hasActiveFollowUp: (sessionId: string, deviceId?: string | null) => boolean,
  isLeadHeldFollowing: (sessionId: string) => boolean = () => false,
): ReadonlySet<string> {
  const keys = new Set<string>();
  const workerIndex = indexActiveOrcaWorkersByLead(sessions);
  for (const session of sessions) {
    if (session.status !== 'active' || session.orcaRole !== 'lead') continue;
    const workers = getActiveOrcaWorkersForLead(workerIndex, session);
    if (!isLeadHeldFollowing(session.id)
      && !workers.some(worker => hasActiveFollowUp(worker.sessionId, worker.deviceId))) continue;
    keys.add(orcaLeadSessionKey(session.id, session.deviceLinkDeviceId));
    if (session.canonicalDeviceId) keys.add(orcaLeadSessionKey(session.id, session.canonicalDeviceId));
  }
  return keys;
}

export interface MobileTaskInboxContext {
  projectAliases?: ProjectAliasesByDevice;
  orcaLeadFollowingKeys?: ReadonlySet<string>;
}

export function mobileTaskInboxContextSignals(
  session: Pick<RemoteSession, 'id' | 'deviceLinkDeviceId' | 'canonicalDeviceId' | 'projectDir' | 'workingDir' | 'workspaceKind' | 'companion' | 'remoteHostId'>,
  hasActiveFollowUp = false,
  context?: MobileTaskInboxContext,
) {
  const followingKeys = context?.orcaLeadFollowingKeys;
  return {
    following: hasActiveFollowUp ||
      followingKeys?.has(orcaLeadSessionKey(session.id, session.deviceLinkDeviceId)) === true ||
      (!!session.canonicalDeviceId && followingKeys?.has(orcaLeadSessionKey(session.id, session.canonicalDeviceId)) === true),
    projectMuted: isSessionProjectNotificationsMuted(session, context?.projectAliases),
  };
}

export function mobileSessionIdentityKey(
  session: Pick<RemoteSession, 'id' | 'deviceLinkDeviceId'>,
): string {
  return partnerSessionIdentityKey(session);
}

function activityTimestampMs(session: RemoteSession): number {
  const iso = getSessionInboxActivityAt(session);
  const parsed = iso ? Date.parse(iso) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  const fallback = Date.parse(session.updatedAt ?? session.createdAt ?? '');
  return Number.isFinite(fallback) ? fallback : 0;
}

export function classifyMobileTeammateTasks(
  sessions: readonly RemoteSession[],
  signals: MobileTeammateTaskSignals,
  nowMs: number,
  options?: { historyLimit?: number; groupAssistant?: boolean },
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
        ...mobileTaskInboxContextSignals(session, signals.isFollowing?.(session), signals.inboxContext),
        quietRun: signals.isQuietRun?.(session),
        groupAssistant: options?.groupAssistant,
        turnInboxPolicy: activity?.turnInboxPolicy,
        autoRuns: signals.getAutoRuns?.(session),
      },
    };
  });

  return classifyPartnerTaskList(entries, nowMs, options);
}

export interface MobileHomeTeammateTasksGrouping {
  byTeammateKey: ReadonlyMap<string, MobileTeammateTasksSummary>;
  byGroupId: ReadonlyMap<string, MobileTeammateTasksSummary>;
  claimedSessionKeys: ReadonlySet<string>;
  groupAssistantSessionKeys: ReadonlySet<string>;
}

function parseMobileQualifiedSessionRef(
  rawId: string,
  defaultDeviceId?: string,
): { deviceId: string; sessionId: string } {
  const sep = rawId.indexOf('::');
  if (sep > 0 && sep + 2 < rawId.length) {
    return { deviceId: rawId.slice(0, sep), sessionId: rawId.slice(sep + 2) };
  }
  return { deviceId: defaultDeviceId ?? '', sessionId: rawId };
}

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
        const parsed = parseMobileQualifiedSessionRef(link.target.sessionId, row.host.deviceId);
        followingToKey.set(JSON.stringify([parsed.deviceId, parsed.sessionId]), tmKey);
        if (!anyDeviceFollowingToKey.has(parsed.sessionId)) {
          anyDeviceFollowingToKey.set(parsed.sessionId, tmKey);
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

  const isExplicitPartnerSession = (session: RemoteSession): boolean => {
    if (isTeammateTask(session)) return true;
    if (session.companion?.role === 'collab' && isTaskListSession(session)) return true;
    if (session.createdBySession?.botId) return true;
    const folder = teammateFolderOfProjectPath(sessionProjectDirectory(session));
    if (folder !== null && folder !== 'cindy-default') return true;
    const taskDeviceId = session.deviceLinkDeviceId ?? '';
    return Boolean(
      followingToKey.get(JSON.stringify([taskDeviceId, session.id])) ??
        anyDeviceFollowingToKey.get(session.id),
    );
  };

  return { visibleKeys, mainSessionKeys, resolveKey, isExplicitPartnerSession };
}

export function collectMobileGroupAssistantSessions(
  sessions: readonly RemoteSession[],
  groups: readonly HostedRemoteCollectionItem[],
  isExplicitPartnerSession: (session: RemoteSession) => boolean,
) {
  const validGroupIds = new Set<string>();
  const groupOwnerBySessionKey = new Map<string, string>();
  for (const row of groups) {
    if (row.item.ref.kind !== BOT_GROUP_REMOTE_RESOURCE_KIND) continue;
    const groupId = row.item.ref.id;
    validGroupIds.add(groupId);
    for (const link of row.item.links) {
      if (
        link.rel === BOT_GROUP_ASSISTANT_SESSION_LINK_REL &&
        link.target.kind === 'session' &&
        link.target.sessionId
      ) {
        const parsed = parseMobileQualifiedSessionRef(link.target.sessionId, row.host.deviceId);
        const key = `${parsed.deviceId}:${parsed.sessionId}`;
        if (!groupOwnerBySessionKey.has(key)) groupOwnerBySessionKey.set(key, groupId);
      }
    }
  }

  const groupCandidateSessions = sessions.filter(session => !isExplicitPartnerSession(session));

  for (const session of groupCandidateSessions) {
    const key = mobileSessionIdentityKey(session);
    if (groupOwnerBySessionKey.has(key)) continue;
    const groupId = session.createdBySession?.groupId;
    if (groupId && validGroupIds.has(groupId)) {
      groupOwnerBySessionKey.set(key, groupId);
    }
  }

  for (let hop = 0; hop < 3; hop += 1) {
    let changed = false;
    for (const session of groupCandidateSessions) {
      const key = mobileSessionIdentityKey(session);
      if (groupOwnerBySessionKey.has(key)) continue;
      const origin = session.createdBySession;
      if (!origin?.sessionId) continue;
      const parsedOrigin = parseMobileQualifiedSessionRef(
        origin.sessionId,
        origin.deviceId ?? session.deviceLinkDeviceId ?? '',
      );
      const parentGroupId =
        groupOwnerBySessionKey.get(`${parsedOrigin.deviceId}:${parsedOrigin.sessionId}`) ??
        groupOwnerBySessionKey.get(`${session.deviceLinkDeviceId ?? ''}:${parsedOrigin.sessionId}`);
      if (parentGroupId && validGroupIds.has(parentGroupId)) {
        groupOwnerBySessionKey.set(key, parentGroupId);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const sessionsByGroupId = new Map<string, RemoteSession[]>();
  const claimedByGroup = new Set<string>();
  for (const session of groupCandidateSessions) {
    const identityKey = mobileSessionIdentityKey(session);
    const groupId = groupOwnerBySessionKey.get(identityKey);
    if (!groupId) continue;
    claimedByGroup.add(identityKey);
    const bucket = sessionsByGroupId.get(groupId);
    if (bucket) bucket.push(session);
    else sessionsByGroupId.set(groupId, [session]);
  }

  return { sessionsByGroupId, claimedByGroup };
}

function partitionGroupAssistantSessions(input: {
  sessions: readonly RemoteSession[];
  teammates: readonly HostedRemoteCollectionItem[];
  groups: readonly HostedRemoteCollectionItem[];
  cloudIds: ReadonlySet<string>;
  cindyIds: ReadonlySet<string>;
}) {
  const { mainSessionKeys, resolveKey, isExplicitPartnerSession } = createMobileTeammateKeyResolver({
    teammates: input.teammates,
    cloudIds: input.cloudIds,
    cindyIds: input.cindyIds,
  });
  const eligibleSessions = input.sessions.filter(session =>
    session.status !== 'deleted' && isTaskListSession(session) &&
    !mainSessionKeys.has(mobileSessionIdentityKey(session)),
  );
  return {
    resolveKey,
    eligibleSessions,
    ...collectMobileGroupAssistantSessions(eligibleSessions, input.groups, isExplicitPartnerSession),
  };
}

export function groupAssistantSessionKeysOf(input: {
  sessions: readonly RemoteSession[];
  teammates: readonly HostedRemoteCollectionItem[];
  groups?: readonly HostedRemoteCollectionItem[];
  cloudIds: ReadonlySet<string>;
  cindyIds: ReadonlySet<string>;
}): ReadonlySet<string> {
  return partitionGroupAssistantSessions({ ...input, groups: input.groups ?? [] }).claimedByGroup;
}

export function groupChatDerivedSessionKeysOf(
  sessions: readonly RemoteSession[],
): ReadonlySet<string> {
  const groupKeys = new Set<string>();
  const candidates: RemoteSession[] = [];
  for (const session of sessions) {
    if (session.status === 'deleted') continue;
    const key = mobileSessionIdentityKey(session);
    if (isGroupChatSidebarSession(session)) {
      groupKeys.add(key);
    } else if (session.createdBySession?.sessionId && isTaskListSession(session)) {
      candidates.push(session);
    }
  }
  if (groupKeys.size === 0 || candidates.length === 0) return new Set();
  const derived = new Set<string>();
  for (let hop = 0; hop < 3; hop += 1) {
    let changed = false;
    for (const session of candidates) {
      const key = mobileSessionIdentityKey(session);
      if (groupKeys.has(key)) continue;
      const origin = session.createdBySession;
      if (!origin?.sessionId) continue;
      const parsedOrigin = parseMobileQualifiedSessionRef(
        origin.sessionId,
        origin.deviceId ?? session.deviceLinkDeviceId ?? '',
      );
      const parentMatched =
        groupKeys.has(`${parsedOrigin.deviceId}:${parsedOrigin.sessionId}`)
        || groupKeys.has(`${session.deviceLinkDeviceId ?? ''}:${parsedOrigin.sessionId}`);
      if (parentMatched) {
        groupKeys.add(key);
        derived.add(key);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return derived;
}

export function groupHomeTeammateTasks(input: {
  sessions: readonly RemoteSession[];
  teammates: readonly HostedRemoteCollectionItem[];
  groups?: readonly HostedRemoteCollectionItem[];
  cloudIds: ReadonlySet<string>;
  cindyIds: ReadonlySet<string>;
  signals: MobileTeammateTaskSignals;
  nowMs: number;
}): MobileHomeTeammateTasksGrouping {
  const { sessions, teammates, groups = [], cloudIds, cindyIds, signals, nowMs } = input;
  const { resolveKey, eligibleSessions, sessionsByGroupId, claimedByGroup } = partitionGroupAssistantSessions({
    sessions, teammates, groups, cloudIds, cindyIds,
  });

  const sessionsByKey = new Map<string, RemoteSession[]>();
  for (const session of eligibleSessions) {
    if (claimedByGroup.has(mobileSessionIdentityKey(session))) continue;
    const key = resolveKey(session);
    if (!key) continue;
    const bucket = sessionsByKey.get(key);
    if (bucket) bucket.push(session);
    else sessionsByKey.set(key, [session]);
  }

  const byTeammateKey = new Map<string, MobileTeammateTasksSummary>();
  const byGroupId = new Map<string, MobileTeammateTasksSummary>();
  const claimedSessionKeys = new Set<string>();

  for (const [key, list] of sessionsByKey) {
    const summary = classifyMobileTeammateTasks(list, signals, nowMs);
    byTeammateKey.set(key, summary);
    for (const item of summary.allTasks) {
      if (item.session.status === 'active' && !item.session.pinnedAt) {
        claimedSessionKeys.add(mobileSessionIdentityKey(item.session));
      }
    }
  }

  for (const [groupId, list] of sessionsByGroupId) {
    const summary = classifyMobileTeammateTasks(list, signals, nowMs, { groupAssistant: true });
    byGroupId.set(groupId, summary);
    for (const item of summary.allTasks) {
      if (item.session.status === 'active' && !item.session.pinnedAt) {
        claimedSessionKeys.add(mobileSessionIdentityKey(item.session));
      }
    }
  }

  return { byTeammateKey, byGroupId, claimedSessionKeys, groupAssistantSessionKeys: claimedByGroup };
}

type FieldEquality<T extends object> = { [K in keyof T]-?: (a: T[K], b: T[K]) => boolean };

function sameValue(a: unknown, b: unknown): boolean {
  return a === b;
}

function sameOwnFields<T extends object>(
  a: T | null | undefined,
  b: T | null | undefined,
  fields: FieldEquality<T>,
): boolean {
  if (!a || !b) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(fields).length || keys.length !== Object.keys(b).length) return false;
  const rules = fields as Record<string, ((x: unknown, y: unknown) => boolean) | undefined>;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of keys) {
    const rule = rules[key];
    if (!rule || !Object.prototype.hasOwnProperty.call(right, key) || !rule(left[key], right[key])) return false;
  }
  return true;
}

const TASK_ITEM_EQUALITY: FieldEquality<MobileTeammateTaskItem> = {
  session: sameValue,
  status: sameValue,
  bucket: sameValue,
  inboxSection: sameValue,
  unreadDone: sameValue,
  isRunning: sameValue,
  isSidebarTask: sameValue,
  activityAtMs: sameValue,
};

function sameTaskItems(a: readonly MobileTeammateTaskItem[], b: readonly MobileTeammateTaskItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!sameOwnFields(a[index], b[index], TASK_ITEM_EQUALITY)) return false;
  }
  return true;
}

const SUMMARY_EQUALITY: FieldEquality<MobileTeammateTasksSummary> = {
  allTasks: sameTaskItems,
  sidebarTasks: sameTaskItems,
  inbox: sameTaskItems,
  working: sameTaskItems,
  snoozed: sameTaskItems,
  archived: sameTaskItems,
  channelTasks: sameTaskItems,
  inboxCount: sameValue,
  workingCount: sameValue,
  snoozedCount: sameValue,
  archivedCount: sameValue,
  awaitingCount: sameValue,
  errorCount: sameValue,
  unreadDoneCount: sameValue,
  unreadDoneKeys: sameArrayIdentity,
};

function sameTeammateTasksSummary(
  a: MobileTeammateTasksSummary | null | undefined,
  b: MobileTeammateTasksSummary | null | undefined,
): boolean {
  return sameOwnFields(a, b, SUMMARY_EQUALITY);
}

export function sameTeammateTaskGroupingMaps(
  a: ReadonlyMap<string, MobileTeammateTasksSummary> | undefined,
  b: ReadonlyMap<string, MobileTeammateTasksSummary> | undefined,
): boolean {
  if (!a || !b) return a === b;
  return mapContentEqual(a, b, sameTeammateTasksSummary);
}

export function useStableTeammateTaskGrouping(grouping: MobileHomeTeammateTasksGrouping): MobileHomeTeammateTasksGrouping {
  const byTeammateKey = useStableValue(grouping.byTeammateKey, sameTeammateTaskGroupingMaps);
  const byGroupId = useStableValue(grouping.byGroupId, sameTeammateTaskGroupingMaps);
  return byTeammateKey === grouping.byTeammateKey && byGroupId === grouping.byGroupId
    ? grouping
    : { ...grouping, byTeammateKey, byGroupId };
}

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
