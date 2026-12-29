import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { isGroupChatSidebarSession } from '@cindy/maker-shared/session-list';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { prStatusKey, type SessionPrRef } from '@cindy/maker-shared';
import type { TaskInboxSection } from '@cindy/maker-shared/live-task-priority';
import {
  isTeammateOwnInboxTask,
  parseTurnInboxPolicy,
  taskInboxHandled,
} from '@cindy/maker-shared/live-task-priority';
import {
  classifyPartnerTaskList,
  type ClassifiedPartnerTask,
  type PartnerTaskBucket,
} from '@cindy/maker-shared/partner-workspace-tasks';
import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';

import { usePrActions, usePrRefsForSessions } from '@/contexts/PrRefsContext';
import { useAllProjectInfo } from '@/features/cc-agent/hooks/useProjectInfo';
import { useTaskInboxClock } from '@/features/cc-agent/sidebar/useInboxUnread';
import { useSessionDisplayRunningState } from '@/features/cc-agent/hooks/useSessionDisplayRunningState';
import { sessionInboxActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import {
  useRemoteProjectSessions,
  useRemoteInitialDiscoverySettled,
  useRemoteBootstrapLoadingDeviceIds,
} from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  getRemoteTurnInboxPolicy,
  isRemoteSessionActivityActive,
  useRemoteSessionActivityRevision,
  type RemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { useInboxAutoRuns, type InboxAutoRunReader } from '@/features/scheduler/lib/inboxAutoRuns';
import { useActiveFollowUpSessions } from '@/features/scheduler/lib/scheduleSessionBinding';
import { useCCSessions } from '@/hooks/useCCSessions';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import { useSessionAttentionKinds, type AttentionKind } from '@/lib/sessionAttentionStore';
import {
  getInflightSilencedSessionIdsSnapshot,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';
import {
  useAgentIslandActivitiesFor,
  useAgentIslandActivityMap,
  useLocalTurnInboxPolicies,
} from '@/state/agentIslandActivity';

type LocalSessionActivity = ReturnType<typeof useAgentIslandActivityMap> extends ReadonlyMap<
  string,
  infer V
>
  ? V
  : never;
import { readWorkingPhase, WORKING_PHASE_KEYS } from '../../../shared/workingStatus';
import type { BotDelegationView } from '../../../shared/botDelegation';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import { useBotDelegationRecords } from './botDelegationHistory';
import { useBotGroupList } from './botGroupStore';
import { useRemoteGroupAssistantSessionKeys } from './remoteGroupAssistantSessions';
import {
  isSessionOwnedByExplicitPartner,
  matchesTaskCreators,
  parseQualifiedSessionRef,
  resolveSessionCreatorKeys,
  useTaskCreatorIndex,
  useBotFollowScopesReady,
  withGroupAssistantSessions,
  withGroupChatOriginSessions,
} from './botFollowScopes';
import { isBotPrimaryGeneratedFile } from './botGeneratedArtifacts';
import type { BotChatIdentity } from './BotSessionContentHeader';
import type { BotTaskVisualStatus } from './BotTaskStatusIcon';
import { useCompanionCloud } from './companionCloudStore';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';

export const BOT_WORKSPACE_TASK_LIMIT = 40;
export const BOT_WORKSPACE_OUTPUT_LIMIT = 30;

export type BotTaskBucket = PartnerTaskBucket;

export interface BotWorkspaceTaskItem {
  session: Session;
  bucket: BotTaskBucket | null;
  status: BotTaskVisualStatus;
  inboxSection: TaskInboxSection | null;
  attention: AttentionKind | null;
  unreadDone: boolean;
  isRunning: boolean;
  automatic: boolean;
  activityAt: number;
  workingPhase: string | null;
  compactDetail: string | null;
  startedAtMs: number | null;
}

export interface BotWorkspaceOutputFile {
  key: string;
  name: string;
  absolutePath?: string;
  childSessionId: string | null;
  taskTitle: string;
  at: number;
}

export interface BotWorkspaceTasksSummary {
  allTasks: BotWorkspaceTaskItem[];
  sidebarTasks: BotWorkspaceTaskItem[];
  inbox: BotWorkspaceTaskItem[];
  working: BotWorkspaceTaskItem[];
  snoozed: BotWorkspaceTaskItem[];
  archived: BotWorkspaceTaskItem[];
  silentTasks: BotWorkspaceTaskItem[];
  channelTasks: BotWorkspaceTaskItem[];
  inboxCount: number;
  workingCount: number;
  snoozedCount: number;
  archivedCount: number;
  awaitingCount: number;
  errorCount: number;
  unreadDoneCount: number;
  unreadDoneKeys: string[];
  initialSnapshotReady?: boolean;
}

export interface BotWorkspaceInboxContext {
  isFollowing?: (session: Session) => boolean;
  isQuietRun?: (session: Session) => boolean;
  isProjectMuted?: (session: Session) => boolean;
  getTurnInboxPolicy?: (session: Session) => 'silent' | 'notify' | undefined;
  getAutoRuns?: InboxAutoRunReader;
}

export type BotWorkspaceIdentity = Pick<
  BotChatIdentity,
  'id' | 'templateId' | 'deviceId' | 'sessionId'
>;

const HARNESS_LABEL: Record<string, string> = {
  cc: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

export function botTaskHarnessLabel(session: Pick<Session, 'agentKind'>): string | null {
  return HARNESS_LABEL[session.agentKind] ?? null;
}

export function botTaskLiveDetail(
  item: Pick<BotWorkspaceTaskItem, 'workingPhase' | 'status'>,
  t: TFunction,
): string | null {
  if (item.status !== 'running') return null;
  const phase = readWorkingPhase(item.workingPhase ?? undefined);
  return t(WORKING_PHASE_KEYS[phase ?? 'processing']);
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

const EMPTY_RUNNING_SNAPSHOT: ReadonlyMap<string, SessionStatusInfo> = new Map();

function hasLivePendingInteraction(info: SessionStatusInfo | null | undefined): boolean {
  if (!info) return false;
  return Boolean(
    info.hasPendingAskUser ||
      info.hasPendingPermission ||
      info.hasPendingPlanReview ||
      info.hasPendingPluginSetup ||
      info.hasActionableInputHandoff === true,
  );
}

function buildTaskInput(
  session: Session,
  displayRunningIds: ReadonlySet<string>,
  attentionKinds: ReadonlyMap<string, AttentionKind>,
  localActivityMap: ReadonlyMap<string, LocalSessionActivity>,
  getRemoteActivity: (sessionId: string, deviceId: string) => RemoteSessionActivity | null | undefined,
  localRunningSnapshot: ReadonlyMap<string, SessionStatusInfo> = EMPTY_RUNNING_SNAPSHOT,
  inboxContext?: BotWorkspaceInboxContext,
) {
  const isRemote = Boolean(session.deviceLinkDeviceId);
  const remoteActivity = session.deviceLinkDeviceId
    ? (getRemoteActivity(session.id, session.deviceLinkDeviceId) ?? null)
    : null;
  const localActivity = isRemote ? null : (localActivityMap.get(session.id) ?? null);
  const runningInfo = isRemote ? null : (localRunningSnapshot.get(session.id) ?? null);

  const sharedAttention = attentionKinds.get(session.id) ?? null;
  const rawAttention: AttentionKind | null = isRemote
    ? sharedAttention && sharedAttention !== 'done'
      ? sharedAttention
      : null
    : sharedAttention;
  const isRunning = isRemote
    ? Boolean(
        remoteActivity &&
          remoteActivity.phase === 'running' &&
          isRemoteSessionActivityActive(remoteActivity),
      )
    : displayRunningIds.has(session.id) ||
      Boolean(runningInfo?.isRunning) ||
      localActivity?.phase === 'running' ||
      session.autoContinuePending === true;

  const hasPendingInteraction =
    hasLivePendingInteraction(runningInfo) ||
    localActivity?.phase === 'needs-interaction' ||
    remoteActivity?.phase === 'needs-interaction' ||
    (rawAttention === 'awaiting' && (!isRunning || isRemote));
  const hasError =
    rawAttention === 'error' ||
    localActivity?.phase === 'error' ||
    remoteActivity?.phase === 'error' ||
    Boolean(runningInfo?.hasError);
  const hasUnreadCompletion =
    rawAttention === 'done' ||
    (remoteActivity?.phase === 'completed' && remoteActivity.attention === true);

  const activityAt = sessionInboxActivityMs(session);
  const workingPhase = isRemote
    ? (remoteActivity?.workingPhase ?? null)
    : (localActivity?.workingPhase ?? null);
  const compactDetail = isRemote
    ? (remoteActivity?.compactDetail ?? null)
    : (localActivity?.compactDetail ?? null);
  const startedAtMs = isRemote ? null : (localActivity?.startedAtMs ?? null);

  return {
    input: {
      session,
      activityAtMs: activityAt,
      signals: {
        hasPendingInteraction,
        hasError,
        isRunning,
        hasUnreadCompletion,
        following: inboxContext?.isFollowing?.(session),
        quietRun: inboxContext?.isQuietRun?.(session),
        projectMuted: inboxContext?.isProjectMuted?.(session),
        turnInboxPolicy:
          inboxContext?.getTurnInboxPolicy?.(session) ?? remoteActivity?.turnInboxPolicy,
        autoRuns: inboxContext?.getAutoRuns?.(session),
      },
    },
    meta: {
      automatic: session.companion?.role === 'routine' || session.source === 'scheduler',
      isRunning,
      workingPhase,
      compactDetail,
      startedAtMs,
    },
  };
}

export function classifyBotWorkspaceTasks(
  sessions: readonly Session[],
  displayRunningIds: ReadonlySet<string>,
  attentionKinds: ReadonlyMap<string, AttentionKind>,
  localActivityMap: ReadonlyMap<string, LocalSessionActivity>,
  getRemoteActivity: (
    sessionId: string,
    deviceId: string,
  ) => RemoteSessionActivity | null | undefined = getRemoteSessionActivity,
  localRunningSnapshot: ReadonlyMap<string, SessionStatusInfo> = EMPTY_RUNNING_SNAPSHOT,
  historyLimit = Infinity,
  inboxContext?: BotWorkspaceInboxContext,
  options?: { groupAssistant?: boolean; nowMs?: number },
): BotWorkspaceTasksSummary {
  const metaBySession = new Map<Session, ReturnType<typeof buildTaskInput>['meta']>();
  const inputs = sessions.map((session) => {
    const built = buildTaskInput(
      session,
      displayRunningIds,
      attentionKinds,
      localActivityMap,
      getRemoteActivity,
      localRunningSnapshot,
      inboxContext,
    );
    metaBySession.set(session, built.meta);
    return { ...built.input, signals: { ...built.input.signals, groupAssistant: options?.groupAssistant } };
  });

  const shared = classifyPartnerTaskList(inputs, options?.nowMs ?? Date.now(), { historyLimit });
  const toDesktopItem = (
    classified: ClassifiedPartnerTask<Session>,
  ): BotWorkspaceTaskItem => {
    const meta = metaBySession.get(classified.session)!;
    const attention: AttentionKind | null =
      classified.status === 'awaiting'
        ? 'awaiting'
        : classified.status === 'error'
          ? 'error'
          : classified.unreadDone
            ? 'done'
            : null;
    return {
      session: classified.session,
      bucket: classified.bucket,
      status: classified.status,
      inboxSection: classified.inboxSection,
      attention,
      unreadDone: classified.unreadDone,
      isRunning: meta.isRunning,
      automatic: meta.automatic,
      activityAt: classified.activityAtMs,
      workingPhase: meta.workingPhase,
      compactDetail: meta.compactDetail,
      startedAtMs: meta.startedAtMs,
    };
  };

  const inbox = shared.inbox.map(toDesktopItem);
  const working = shared.working.map(toDesktopItem);
  const snoozed = shared.snoozed.map(toDesktopItem);
  const archived = shared.archived.map(toDesktopItem);
  const signalsBySession = new Map(inputs.map((input) => [input.session, input.signals]));
  const silentTasks = shared.allTasks
    .filter((classified) => {
      const session = classified.session;
      if (session.status !== 'active' || classified.bucket !== null || classified.inboxSection !== null) {
        return false;
      }
      const signals = signalsBySession.get(session);
      const turnInboxPolicy = signals?.turnInboxPolicy ?? parseTurnInboxPolicy(session.lastTurnInboxPolicy);
      if (turnInboxPolicy !== 'silent') return false;
      if (isTeammateOwnInboxTask(session)) return false;
      if (signals?.projectMuted) return false;
      return !(session.pinnedAt && taskInboxHandled(session));
    })
    .map(toDesktopItem);
  const allTasks = [...inbox, ...working, ...snoozed, ...archived,
    ...shared.allTasks.filter((item) => item.bucket === null).map(toDesktopItem)];
  const desktopItemBySession = new Map(allTasks.map((item) => [item.session, item]));
  const sidebarTasks = shared.sidebarTasks
    .map((item) => desktopItemBySession.get(item.session))
    .filter((item): item is BotWorkspaceTaskItem => item !== undefined);
  const channelTasks = shared.channelTasks
    .map((item) => desktopItemBySession.get(item.session))
    .filter((item): item is BotWorkspaceTaskItem => item !== undefined);

  return {
    allTasks,
    sidebarTasks,
    inbox,
    working,
    snoozed,
    archived,
    silentTasks,
    channelTasks,
    inboxCount: shared.inboxCount,
    workingCount: shared.workingCount,
    snoozedCount: shared.snoozedCount,
    archivedCount: shared.archivedCount,
    awaitingCount: shared.awaitingCount,
    errorCount: shared.errorCount,
    unreadDoneCount: shared.unreadDoneCount,
    unreadDoneKeys: shared.unreadDoneKeys,
  };
}

function useBotWorkspaceInboxContext(sessions: readonly Session[]): BotWorkspaceInboxContext {
  const followingSessions = useActiveFollowUpSessions(sessions);
  const getAutoRuns = useInboxAutoRuns();
  const inflightSilencedSessions = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  const localInboxPolicies = useLocalTurnInboxPolicies();
  const { local: localProjectInfo, remote: remoteProjectInfo } = useAllProjectInfo();

  return useMemo(
    () => ({
      isFollowing: (session) => followingSessions.has(session),
      isQuietRun: (session) =>
        !session.deviceLinkDeviceId && inflightSilencedSessions.has(session.id),
      isProjectMuted: (session) =>
        isSessionProjectNotificationsMuted(session, remoteProjectInfo, {
          localSnapshot: localProjectInfo,
        }),
      getTurnInboxPolicy: (session) =>
        session.deviceLinkDeviceId
          ? getRemoteTurnInboxPolicy(session.id, session.deviceLinkDeviceId)
          : localInboxPolicies.get(session.id),
      getAutoRuns,
    }),
    [
      followingSessions,
      getAutoRuns,
      inflightSilencedSessions,
      localInboxPolicies,
      localProjectInfo,
      remoteProjectInfo,
    ],
  );
}

function useLocalRunningSnapshot(): ReadonlyMap<string, SessionStatusInfo> {
  return useSyncExternalStore(
    makerChatStore.subscribeAll,
    makerChatStore.getRunningSnapshot,
  );
}

export function useBotWorkspaceOutputs(
  sessionId: string,
  botId: string,
): BotWorkspaceOutputFile[] {
  const delegations = useBotDelegationRecords(sessionId);
  return useMemo(() => {
    const files: BotWorkspaceOutputFile[] = [];
    for (const delegation of delegations) {
      if (delegation.requestingBotId !== botId || delegation.status !== 'completed') continue;
      for (const artifact of delegation.artifacts) {
        if (artifact.status === 'deleted') continue;
        const name = basename(artifact.path);
        if (
          !isBotPrimaryGeneratedFile({
            path: artifact.absolutePath ?? artifact.path,
            name,
            source: 'tool',
          })
        ) {
          continue;
        }
        files.push({
          key: `${delegation.id}:${artifact.path}`,
          name,
          absolutePath: artifact.absolutePath,
          childSessionId: delegation.childSessionId,
          taskTitle: delegation.title,
          at: delegation.completedAt ?? delegation.updatedAt,
        });
      }
    }
    return files.sort((a, b) => b.at - a.at).slice(0, BOT_WORKSPACE_OUTPUT_LIMIT);
  }, [botId, delegations]);
}

export interface UseBotWorkspaceDataResult extends BotWorkspaceTasksSummary {
  prs: SessionPrRef[];
  files: BotWorkspaceOutputFile[];
  delegationsByChildId: ReadonlyMap<string, BotDelegationView>;
  creatorKey: string;
}

export function useBotWorkspaceData(
  bot: BotWorkspaceIdentity,
  opts?: { refreshRemote?: boolean; subscribePrs?: boolean },
): UseBotWorkspaceDataResult {
  const refreshRemote = opts?.refreshRemote ?? true;
  const subscribePrs = opts?.subscribePrs ?? true;

  const { sessions: local } = useCCSessions({ includeArchived: 'all' });
  const remote = useRemoteProjectSessions();
  const creators = useTaskCreatorIndex();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const remoteBots = useRemoteBots();

  const creatorKey = taskCreatorFilterKey(
    cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot,
    cloud,
  );

  const hostsKey = useMemo(
    () =>
      JSON.stringify([
        ...new Map(
          remoteBots
            .filter(
              (row) =>
                row.online &&
                taskCreatorFilterKey(
                  cindyIds.has(row.id) ? { ...row, templateId: 'cindy' } : row,
                  cloud,
                ) === creatorKey,
            )
            .map((row) => [row.deviceId, row.deviceName]),
        ).entries(),
      ]),
    [remoteBots, cindyIds, cloud, creatorKey],
  );

  useEffect(() => {
    if (!refreshRemote) return;
    for (const [id, name] of JSON.parse(hostsKey) as Array<[string, string]>) {
      for (const status of ['active', 'archived'] as const) {
        void refreshRemoteDeviceSessions(id, name, { status, coalescingMode: 'weak' });
      }
    }
  }, [hostsKey, refreshRemote]);

  const { groups: botGroups } = useBotGroupList();
  const remoteGroupSessionKeys = useRemoteGroupAssistantSessionKeys();
  const groupOwnedSessionKeys = useMemo(() => {
    const activeGroups = botGroups.filter((group) => !group.archived && !group.dissolvedAt);
    if (activeGroups.length === 0) return null;
    const byGroup = collectGroupAssistantSessions([...local, ...remote], activeGroups, creators, remoteGroupSessionKeys);
    if (byGroup.size === 0) return null;
    const keys = new Set<string>();
    for (const list of byGroup.values()) {
      for (const task of list) {
        keys.add(`${task.deviceLinkDeviceId ?? ''}:${task.id}`);
      }
    }
    return keys;
  }, [botGroups, local, remote, creators, remoteGroupSessionKeys]);

  const rawTasks = useMemo(
    () =>
      [...local, ...remote]
        .filter(
          (task) =>
            task.id !== bot.sessionId &&
            isTaskListSession(task) &&
            (task.status === 'active' || task.status === 'archived') &&
            !groupOwnedSessionKeys?.has(`${task.deviceLinkDeviceId ?? ''}:${task.id}`) &&
            matchesTaskCreators(task, [creatorKey], creators),
        ),
    [local, remote, creators, creatorKey, bot.sessionId, groupOwnedSessionKeys],
  );

  const localRunningSnapshot = useLocalRunningSnapshot();
  const localRunningIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, info] of localRunningSnapshot) {
      if (info.isRunning) ids.add(id);
    }
    return ids;
  }, [localRunningSnapshot]);
  const { displayRunningSessionIds } = useSessionDisplayRunningState(rawTasks, localRunningIds);
  const attentionKinds = useSessionAttentionKinds();
  const localActivityMap = useAgentIslandActivityMap();
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const inboxContext = useBotWorkspaceInboxContext(rawTasks);
  const nowMs = useTaskInboxClock(rawTasks, inboxContext.getAutoRuns);

  const summary = useMemo(
    () => {
      void remoteActivityRevision;
      return classifyBotWorkspaceTasks(
        rawTasks,
        displayRunningSessionIds,
        attentionKinds,
        localActivityMap,
        getRemoteSessionActivity,
        localRunningSnapshot,
        BOT_WORKSPACE_TASK_LIMIT,
        inboxContext,
        { nowMs },
      );
    },
    [
      nowMs,
      rawTasks,
      displayRunningSessionIds,
      attentionKinds,
      localActivityMap,
      remoteActivityRevision,
      localRunningSnapshot,
      inboxContext,
    ],
  );

  const taskIds = useMemo(() => summary.allTasks.map(({ session }) => session.id), [summary.allTasks]);
  const { registerPrConsumer } = usePrActions();
  useEffect(() => {
    if (!subscribePrs) return;
    const stops = rawTasks.map((task) => registerPrConsumer(task.id, task.deviceLinkDeviceId));
    return () => stops.forEach((stop) => stop());
  }, [rawTasks, registerPrConsumer, subscribePrs]);

  const refs = usePrRefsForSessions(subscribePrs ? taskIds : []);
  const prs = useMemo(() => {
    const unique = new Map<string, SessionPrRef>();
    for (const ref of [...refs].sort((a, b) => b.lastSeenAt - a.lastSeenAt)) {
      const refKey = prStatusKey(ref);
      if (!unique.has(refKey)) unique.set(refKey, ref);
    }
    return [...unique.values()].slice(0, BOT_WORKSPACE_OUTPUT_LIMIT);
  }, [refs]);

  const delegations = useBotDelegationRecords(bot.sessionId ?? null);
  const delegationsByChildId = useMemo(() => {
    const map = new Map<string, BotDelegationView>();
    for (const row of delegations) {
      if (row.childSessionId) map.set(row.childSessionId, row);
    }
    return map;
  }, [delegations]);
  const files = useBotWorkspaceOutputs(bot.sessionId ?? '', bot.id);

  return {
    ...summary,
    prs,
    files,
    delegationsByChildId,
    creatorKey,
  };
}

function useGroupedSessionIds(grouped: ReadonlyMap<string, readonly Session[]>): string[] {
  return useMemo(() => {
    const ids: string[] = [];
    for (const sessions of grouped.values()) {
      for (const session of sessions) ids.push(session.id);
    }
    return ids;
  }, [grouped]);
}

export interface SidebarPartnerDescriptor {
  rowKey: string;
  bot: BotWorkspaceIdentity;
}

export function useBotNestedTasksMap(
  partners: readonly SidebarPartnerDescriptor[],
  excludedSessionKeys?: ReadonlySet<string>,
): ReadonlyMap<string, BotWorkspaceTasksSummary> {
  const { sessions: local, isLoading, error } = useCCSessions({ includeArchived: 'active' });
  const remote = useRemoteProjectSessions();
  const remoteDiscoverySettled = useRemoteInitialDiscoverySettled();
  const remoteLoadingDeviceIds = useRemoteBootstrapLoadingDeviceIds();
  const followScopesReady = useBotFollowScopesReady();
  const initialSnapshotReady = !isLoading && !error && followScopesReady && remoteDiscoverySettled && remoteLoadingDeviceIds.size === 0;
  const creators = useTaskCreatorIndex();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();

  const partnerKeys = useMemo(
    () =>
      partners.map((partner) => ({
        rowKey: partner.rowKey,
        sessionId: partner.bot.sessionId ?? null,
        creatorKey: taskCreatorFilterKey(
          cindyIds.has(partner.bot.id) ? { ...partner.bot, templateId: 'cindy' } : partner.bot,
          cloud,
        ),
      })),
    [partners, cindyIds, cloud],
  );

  const allSessions = useMemo(
    () =>
      [...local, ...remote].filter(
        (task) =>
          isTaskListSession(task) &&
          task.status === 'active' &&
          !excludedSessionKeys?.has(`${task.deviceLinkDeviceId ?? ''}:${task.id}`),
      ),
    [local, remote, excludedSessionKeys],
  );

  const localRunningSnapshot = useLocalRunningSnapshot();
  const localRunningIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, info] of localRunningSnapshot) {
      if (info.isRunning) ids.add(id);
    }
    return ids;
  }, [localRunningSnapshot]);
  const { displayRunningSessionIds } = useSessionDisplayRunningState(allSessions, localRunningIds);
  const attentionKinds = useSessionAttentionKinds();
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const inboxContext = useBotWorkspaceInboxContext(allSessions);
  const nowMs = useTaskInboxClock(allSessions, inboxContext.getAutoRuns);

  const byCreator = useMemo(() => {
    const tasks = new Map<string, Session[]>();
    for (const entry of partnerKeys) {
      if (!tasks.has(entry.creatorKey)) tasks.set(entry.creatorKey, []);
    }
    if (tasks.size === 0) return tasks;
    for (const session of allSessions) {
      const keys = resolveSessionCreatorKeys(session, creators);
      if (!keys) continue;
      for (const key of keys) tasks.get(key)?.push(session);
    }
    return tasks;
  }, [partnerKeys, allSessions, creators]);
  const localActivityMap = useAgentIslandActivitiesFor(useGroupedSessionIds(byCreator));

  return useMemo(() => {
    void remoteActivityRevision;
    const result = new Map<string, BotWorkspaceTasksSummary>();
    for (const entry of partnerKeys) {
      const matched = (byCreator.get(entry.creatorKey) ?? []).filter(
        (task) => task.id !== entry.sessionId,
      );
      if (matched.length === 0 && !initialSnapshotReady) continue;
      result.set(
        entry.rowKey,
        {
          ...classifyBotWorkspaceTasks(
            matched,
            displayRunningSessionIds,
            attentionKinds,
            localActivityMap,
            getRemoteSessionActivity,
            localRunningSnapshot,
            Infinity,
            inboxContext,
            { nowMs },
          ),
          initialSnapshotReady,
        },
      );
    }
    return result;
  }, [
    initialSnapshotReady,
    nowMs,
    partnerKeys,
    byCreator,
    displayRunningSessionIds,
    attentionKinds,
    localActivityMap,
    remoteActivityRevision,
    localRunningSnapshot,
    inboxContext,
  ]);
}

export function collectGroupAssistantSessions(
  sessions: readonly Session[],
  groups: readonly Pick<BotGroupSummary, 'id' | 'assistantSessionIds'>[],
  taskCreatorIndex: ReadonlyMap<string, ReadonlySet<string>>,
  extraGroupSessionKeys?: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Session[]> {
  const result = new Map<string, Session[]>();
  const validGroupIds = new Set(groups.map((group) => group.id));
  if (validGroupIds.size === 0) return result;

  const sessionKey = (id: string, deviceId?: string | null) => `${deviceId ?? ''}:${id}`;
  const ownerBySessionKey = new Map<string, string>();

  for (const group of groups) {
    for (const rawId of group.assistantSessionIds ?? []) {
      const parsed = parseQualifiedSessionRef(rawId);
      const key = sessionKey(parsed.sessionId, parsed.deviceId);
      if (!ownerBySessionKey.has(key)) ownerBySessionKey.set(key, group.id);
    }
    const extras = extraGroupSessionKeys?.get(group.id);
    if (extras) {
      for (const key of extras) {
        if (!ownerBySessionKey.has(key)) ownerBySessionKey.set(key, group.id);
      }
    }
  }

  const children: Session[] = [];
  for (const session of sessions) {
    const origin = session.createdBySession;
    if (!origin || session.status === 'deleted' || !isTaskListSession(session)) continue;
    const key = sessionKey(session.id, session.deviceLinkDeviceId);
    if (ownerBySessionKey.has(key) || isSessionOwnedByExplicitPartner(session, taskCreatorIndex)) continue;
    const groupId = origin.groupId;
    if (groupId && validGroupIds.has(groupId)) {
      ownerBySessionKey.set(key, groupId);
    } else if (origin.sessionId) {
      children.push(session);
    }
  }
  if (ownerBySessionKey.size === 0) return result;

  for (let hop = 0; hop < 3; hop += 1) {
    let changed = false;
    for (const session of children) {
      const key = sessionKey(session.id, session.deviceLinkDeviceId);
      if (ownerBySessionKey.has(key)) continue;
      const origin = session.createdBySession;
      if (!origin?.sessionId) continue;
      const parsedOrigin = parseQualifiedSessionRef(
        origin.sessionId,
        origin.deviceId ?? session.deviceLinkDeviceId ?? undefined,
      );
      const parentKey = sessionKey(parsedOrigin.sessionId, parsedOrigin.deviceId);
      const parentGroupId =
        ownerBySessionKey.get(parentKey) ??
        ownerBySessionKey.get(sessionKey(parsedOrigin.sessionId, session.deviceLinkDeviceId));
      if (parentGroupId && validGroupIds.has(parentGroupId)) {
        ownerBySessionKey.set(key, parentGroupId);
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (const session of sessions) {
    if (session.status === 'deleted' || !isTaskListSession(session)) continue;
    const groupId = ownerBySessionKey.get(sessionKey(session.id, session.deviceLinkDeviceId));
    if (!groupId || isSessionOwnedByExplicitPartner(session, taskCreatorIndex)) continue;
    const bucket = result.get(groupId);
    if (bucket) bucket.push(session);
    else result.set(groupId, [session]);
  }

  return result;
}

export function collectGroupChatOriginSessions(
  sessions: readonly Session[],
): Session[] {
  const sessionKey = (id: string, deviceId?: string | null) => `${deviceId ?? ''}:${id}`;
  const groupKeys = new Set<string>();
  const candidates: Session[] = [];
  for (const session of sessions) {
    if (session.status === 'deleted') continue;
    const key = sessionKey(session.id, session.deviceLinkDeviceId);
    if (isGroupChatSidebarSession(session)) {
      groupKeys.add(key);
    } else if (session.createdBySession?.sessionId && isTaskListSession(session)) {
      candidates.push(session);
    }
  }
  if (groupKeys.size === 0 || candidates.length === 0) return [];
  const derived: Session[] = [];
  for (let hop = 0; hop < 3; hop += 1) {
    let changed = false;
    for (const session of candidates) {
      const key = sessionKey(session.id, session.deviceLinkDeviceId);
      if (groupKeys.has(key)) continue;
      const origin = session.createdBySession;
      if (!origin?.sessionId) continue;
      const parsedOrigin = parseQualifiedSessionRef(
        origin.sessionId,
        origin.deviceId ?? session.deviceLinkDeviceId ?? undefined,
      );
      const parentMatched =
        groupKeys.has(sessionKey(parsedOrigin.sessionId, parsedOrigin.deviceId))
        || groupKeys.has(sessionKey(parsedOrigin.sessionId, session.deviceLinkDeviceId));
      if (parentMatched) {
        groupKeys.add(key);
        derived.push(session);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return derived;
}

export function useTaskCreatorIndexWithGroupTasks(sessions: readonly Session[]) {
  const index = useTaskCreatorIndex();
  const { groups } = useBotGroupList();
  const remoteGroupSessionKeys = useRemoteGroupAssistantSessionKeys();
  return useMemo(
    () =>
      withGroupChatOriginSessions(
        withGroupAssistantSessions(index, collectGroupAssistantSessions(sessions, groups, index, remoteGroupSessionKeys)),
        collectGroupChatOriginSessions(sessions),
      ),
    [index, sessions, groups, remoteGroupSessionKeys],
  );
}

export function useGroupNestedTasksMap(
  groups: readonly BotGroupSummary[],
  nowMs?: number,
): ReadonlyMap<string, BotWorkspaceTasksSummary> {
  const { sessions: local } = useCCSessions({ includeArchived: 'active' });
  const remote = useRemoteProjectSessions();
  const creators = useTaskCreatorIndex();
  const remoteGroupSessionKeys = useRemoteGroupAssistantSessionKeys();

  const allSessions = useMemo(
    () =>
      [...local, ...remote].filter(
        (task) => isTaskListSession(task) && task.status === 'active',
      ),
    [local, remote],
  );

  const localRunningSnapshot = useLocalRunningSnapshot();
  const localRunningIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, info] of localRunningSnapshot) {
      if (info.isRunning) ids.add(id);
    }
    return ids;
  }, [localRunningSnapshot]);
  const { displayRunningSessionIds } = useSessionDisplayRunningState(allSessions, localRunningIds);
  const attentionKinds = useSessionAttentionKinds();
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const inboxContext = useBotWorkspaceInboxContext(allSessions);

  const byGroup = useMemo(
    () => collectGroupAssistantSessions(allSessions, groups, creators, remoteGroupSessionKeys),
    [allSessions, groups, creators, remoteGroupSessionKeys],
  );
  const localActivityMap = useAgentIslandActivitiesFor(useGroupedSessionIds(byGroup));

  return useMemo(() => {
    void remoteActivityRevision;
    const result = new Map<string, BotWorkspaceTasksSummary>();
    for (const [groupId, matched] of byGroup) {
      if (matched.length === 0) continue;
      const summary = classifyBotWorkspaceTasks(
        matched,
        displayRunningSessionIds,
        attentionKinds,
        localActivityMap,
        getRemoteSessionActivity,
        localRunningSnapshot,
        Infinity,
        inboxContext,
        { groupAssistant: true, nowMs },
      );
      result.set(groupId, summary);
    }
    return result;
  }, [
    byGroup,
    nowMs,
    displayRunningSessionIds,
    attentionKinds,
    localActivityMap,
    remoteActivityRevision,
    localRunningSnapshot,
    inboxContext,
  ]);
}
