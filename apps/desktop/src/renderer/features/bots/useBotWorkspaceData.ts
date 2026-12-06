/**
 * Read-only partner workspace projection shared between the left sidebar nested tasks
 * and the right-sidebar「近况」partner workspace panel.
 *
 * Zero new persistence tables: projects directly from existing session, remote session,
 * attention, activity, PR ref, and delegation stores so Claude Code / Codex / Pi and
 * ACP plugin engines all report live progress through the exact same pipeline.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { prStatusKey, type SessionPrRef } from '@cindy/maker-shared';
import {
  isTeammateOwnInboxTask,
  taskInboxSection,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';

import { usePrActions, usePrRefsForSessions } from '@/contexts/PrRefsContext';
import { useSessionDisplayRunningState } from '@/features/cc-agent/hooks/useSessionDisplayRunningState';
import { sessionActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
  useRemoteSessionActivityRevision,
  type RemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import { useSessionAttentionKinds, type AttentionKind } from '@/lib/sessionAttentionStore';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';

type LocalSessionActivity = ReturnType<typeof useAgentIslandActivityMap> extends ReadonlyMap<
  string,
  infer V
>
  ? V
  : never;
import { readWorkingPhase, WORKING_PHASE_KEYS } from '../../../shared/workingStatus';
import type { BotDelegationView } from '../../../shared/botDelegation';
import { useBotDelegationRecords } from './botDelegationHistory';
import { matchesTaskCreators, useTaskCreatorIndex } from './botFollowScopes';
import { isBotPrimaryGeneratedFile } from './botGeneratedArtifacts';
import type { BotChatIdentity } from './BotSessionContentHeader';
import type { BotTaskVisualStatus } from './BotTaskStatusIcon';
import { useCompanionCloud } from './companionCloudStore';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';

export const BOT_WORKSPACE_TASK_LIMIT = 40;
export const BOT_WORKSPACE_OUTPUT_LIMIT = 30;

export type BotTaskBucket = 'needsYou' | 'inProgress' | 'planned' | 'done';

export interface BotWorkspaceTaskItem {
  session: Session;
  bucket: BotTaskBucket;
  status: BotTaskVisualStatus;
  /** Shared Inbox section (`inbox` = 待处理, `working` = 进行中, `archived`/`snoozed`/`null` = 已处理). */
  inboxSection: TaskInboxSection | null;
  attention: AttentionKind | null;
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
  /** Active sidebar tasks using Cindy's native Inbox 待处理 + 进行中 definition (已处理 recedes to right panel). */
  sidebarTasks: BotWorkspaceTaskItem[];
  needsYou: BotWorkspaceTaskItem[];
  inProgress: BotWorkspaceTaskItem[];
  planned: BotWorkspaceTaskItem[];
  done: BotWorkspaceTaskItem[];
  needsYouCount: number;
  inProgressCount: number;
  plannedCount: number;
  doneCount: number;
  unreadDoneCount: number;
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

function resolveTaskItem(
  session: Session,
  displayRunningIds: ReadonlySet<string>,
  attentionKinds: ReadonlyMap<string, AttentionKind>,
  localActivityMap: ReadonlyMap<string, LocalSessionActivity>,
  getRemoteActivity: (sessionId: string, deviceId: string) => RemoteSessionActivity | null | undefined,
  localRunningSnapshot: ReadonlyMap<string, SessionStatusInfo> = EMPTY_RUNNING_SNAPSHOT,
): BotWorkspaceTaskItem {
  const isRemote = Boolean(session.deviceLinkDeviceId);
  const remoteActivity = session.deviceLinkDeviceId
    ? (getRemoteActivity(session.id, session.deviceLinkDeviceId) ?? null)
    : null;
  const localActivity = isRemote ? null : (localActivityMap.get(session.id) ?? null);
  const runningInfo = isRemote ? null : (localRunningSnapshot.get(session.id) ?? null);

  const rawAttention = attentionKinds.get(session.id) ?? null;
  const hasInterruptedTurn = Boolean(
    session.interruptedTurnStartedAt && !session.autoContinuePending,
  );
  const hasPendingInteraction =
    hasLivePendingInteraction(runningInfo) ||
    localActivity?.phase === 'needs-interaction' ||
    remoteActivity?.phase === 'needs-interaction' ||
    session.orcaHasPendingQuestion === true;
  const hasError =
    rawAttention === 'error' ||
    localActivity?.phase === 'error' ||
    remoteActivity?.phase === 'error' ||
    hasInterruptedTurn ||
    Boolean(runningInfo?.hasError);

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

  const isAwaiting =
    hasPendingInteraction || (rawAttention === 'awaiting' && (!isRunning || isRemote));

  const hasUnreadCompletion = rawAttention === 'done' ||
    (remoteActivity?.phase === 'completed' && remoteActivity.attention === true);
  const isUnstartedDraft =
    !isRunning &&
    !isAwaiting &&
    !hasError &&
    !rawAttention &&
    !hasUnreadCompletion &&
    session.status === 'active' &&
    !session.userSendAt &&
    !session.lastTurnEndedAt &&
    !session.archivedAt &&
    !session.inboxHandledAt &&
    !session.lastActivityAt;

  const status: BotTaskVisualStatus = isAwaiting
    ? 'awaiting'
    : hasError
      ? 'error'
      : isRunning
        ? 'running'
        : isUnstartedDraft
          ? 'planned'
          : 'done';

  const attention: AttentionKind | null =
    status === 'awaiting'
      ? 'awaiting'
      : status === 'error'
        ? 'error'
        : status === 'done' && hasUnreadCompletion
          ? 'done'
          : null;

  const bucket: BotTaskBucket =
    status === 'error' || status === 'awaiting'
      ? 'needsYou'
      : status === 'running'
        ? 'inProgress'
        : status === 'planned'
          ? 'planned'
          : 'done';

  const inboxSection: TaskInboxSection | null = taskInboxSection(
    session,
    {
      waiting: status === 'error' || status === 'awaiting',
      running: status === 'running',
      unread: status === 'done' && attention === 'done',
      teammate: isTeammateOwnInboxTask(session),
    },
    Date.now(),
  );

  const automatic = session.companion?.role === 'routine' || session.source === 'scheduler';
  const activityAt = sessionActivityMs(session);
  const workingPhase = isRemote
    ? (remoteActivity?.workingPhase ?? null)
    : (localActivity?.workingPhase ?? null);
  const compactDetail = isRemote
    ? (remoteActivity?.compactDetail ?? null)
    : (localActivity?.compactDetail ?? null);
  const startedAtMs = isRemote ? null : (localActivity?.startedAtMs ?? null);

  return {
    session,
    bucket,
    status,
    inboxSection,
    attention,
    isRunning,
    automatic,
    activityAt,
    workingPhase,
    compactDetail,
    startedAtMs,
  };
}

/**
 * Pure classification and ordering for partner-attributed tasks:
 * - `needsYou`: errors first, then awaiting input, sorted newest first.
 * - `inProgress`: actively running tasks across all harnesses, newest first.
 * - `planned`: unstarted draft tasks, newest first.
 * - `done`: completed / settled / archived tasks (unread results first, then newest first).
 * - `sidebarTasks`: active left-sidebar projection using Cindy's shared Inbox 待处理 (`inbox`) +
 *   进行中 (`working`) definition (plus freshly completed unread items); settled (`已处理`) items
 *   recede automatically to the right panel.
 */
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
): BotWorkspaceTasksSummary {
  const needsYou: BotWorkspaceTaskItem[] = [];
  const inProgress: BotWorkspaceTaskItem[] = [];
  const planned: BotWorkspaceTaskItem[] = [];
  const done: BotWorkspaceTaskItem[] = [];

  for (const session of sessions) {
    const item = resolveTaskItem(
      session,
      displayRunningIds,
      attentionKinds,
      localActivityMap,
      getRemoteActivity,
      localRunningSnapshot,
    );
    if (item.bucket === 'needsYou') needsYou.push(item);
    else if (item.bucket === 'inProgress') inProgress.push(item);
    else if (item.bucket === 'planned') planned.push(item);
    else done.push(item);
  }

  needsYou.sort((a, b) => {
    const aErr = a.status === 'error' ? 1 : 0;
    const bErr = b.status === 'error' ? 1 : 0;
    if (aErr !== bErr) return bErr - aErr;
    return b.activityAt - a.activityAt;
  });
  inProgress.sort((a, b) => b.activityAt - a.activityAt);
  planned.sort((a, b) => b.activityAt - a.activityAt);
  done.sort((a, b) => {
    const aUnread = a.attention === 'done' ? 1 : 0;
    const bUnread = b.attention === 'done' ? 1 : 0;
    if (aUnread !== bUnread) return bUnread - aUnread;
    return b.activityAt - a.activityAt;
  });

  const history = done.filter((item) => item.attention !== 'done' && item.inboxSection !== 'inbox');
  const omitted = new Set(history.slice(historyLimit));
  const recentDone = done.filter((item) => !omitted.has(item));
  const allTasks = [...needsYou, ...inProgress, ...planned, ...recentDone];
  const sidebarTasks = allTasks.filter(
    (item) =>
      item.inboxSection === 'inbox' ||
      item.inboxSection === 'working' ||
      (item.status === 'done' && item.attention === 'done'),
  );
  const unreadDoneCount = done.filter((item) => item.attention === 'done').length;

  return {
    allTasks,
    sidebarTasks,
    needsYou,
    inProgress,
    planned,
    done: recentDone,
    needsYouCount: needsYou.length,
    inProgressCount: inProgress.length,
    plannedCount: planned.length,
    doneCount: recentDone.length,
    unreadDoneCount,
  };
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

  const rawTasks = useMemo(
    () =>
      [...local, ...remote]
        .filter(
          (task) =>
            task.id !== bot.sessionId &&
            task.orcaRole !== 'worker' &&
            (task.status === 'active' || task.status === 'archived') &&
            matchesTaskCreators(task, [creatorKey], creators),
        ),
    [local, remote, creators, creatorKey, bot.sessionId],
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
      );
    },
    [
      rawTasks,
      displayRunningSessionIds,
      attentionKinds,
      localActivityMap,
      remoteActivityRevision,
      localRunningSnapshot,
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

export interface SidebarPartnerDescriptor {
  rowKey: string;
  bot: BotWorkspaceIdentity;
}

/**
 * Single-pass index of attributed tasks per partner for the left sidebar (`TeammatesSection`).
 * Avoids running N hooks or N full scans when rendering the partner list.
 */
export function useBotNestedTasksMap(
  partners: readonly SidebarPartnerDescriptor[],
): ReadonlyMap<string, BotWorkspaceTasksSummary> {
  const { sessions: local } = useCCSessions({ includeArchived: 'active' });
  const remote = useRemoteProjectSessions();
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
        (task) => task.orcaRole !== 'worker' && task.status === 'active',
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
  const localActivityMap = useAgentIslandActivityMap();
  const remoteActivityRevision = useRemoteSessionActivityRevision();

  return useMemo(() => {
    void remoteActivityRevision;
    const result = new Map<string, BotWorkspaceTasksSummary>();
    if (partnerKeys.length === 0) return result;
    const byCreator = new Map<string, Session[]>();
    for (const entry of partnerKeys) {
      if (!byCreator.has(entry.creatorKey)) byCreator.set(entry.creatorKey, []);
    }
    const creatorKeyList = [...byCreator.keys()];
    for (const session of allSessions) {
      for (const creatorKey of creatorKeyList) {
        if (matchesTaskCreators(session, [creatorKey], creators)) {
          byCreator.get(creatorKey)!.push(session);
        }
      }
    }
    for (const entry of partnerKeys) {
      const matched = (byCreator.get(entry.creatorKey) ?? []).filter(
        (task) => task.id !== entry.sessionId,
      );
      if (matched.length === 0) continue;
      result.set(
        entry.rowKey,
        classifyBotWorkspaceTasks(
          matched,
          displayRunningSessionIds,
          attentionKinds,
          localActivityMap,
          getRemoteSessionActivity,
          localRunningSnapshot,
        ),
      );
    }
    return result;
  }, [
    partnerKeys,
    allSessions,
    creators,
    displayRunningSessionIds,
    attentionKinds,
    localActivityMap,
    remoteActivityRevision,
    localRunningSnapshot,
  ]);
}
