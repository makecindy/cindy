import { isTaskListSession, type TaskListSessionIdentity } from './sessionIdentity';
import {
  isTeammateChannelTask,
  isTeammateInboxTask,
  taskInboxSection,
  taskSnoozeUntil,
  type AutoRunTiming,
  type TaskInboxSection,
  type TaskInboxState,
} from './liveTaskPriority';

export type PartnerTaskStatus = 'awaiting' | 'error' | 'running' | 'pending' | 'snoozed' | 'done' | null;
export type PartnerTaskBucket = TaskInboxSection;

export interface PartnerTaskSessionLike extends TaskInboxState, TaskListSessionIdentity {
  id: string;
  deviceLinkDeviceId?: string | null;
  orcaRole?: string | null;
  source?: unknown;
  companion?: { id?: string; role?: unknown; taskProjectDir?: string; channel?: string } | null;
  projectDir?: string | null;
  workingDir?: string | null;
  interruptedTurnStartedAt?: string | number | null;
  autoContinuePending?: boolean | null;
  orcaHasPendingQuestion?: boolean | null;
  lastTurnEndedAt?: string | number | null;
  archivedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  totalTokenUsage?: number | null;
  lastUserMessageOrigin?: string | null;
}

export interface PartnerTaskSignals {
  hasPendingInteraction: boolean;
  hasError: boolean;
  isRunning: boolean;
  hasUnreadCompletion: boolean;
  following?: boolean;
  quietRun?: boolean;
  projectMuted?: boolean;
  groupAssistant?: boolean;
  turnInboxPolicy?: 'silent' | 'notify';
  autoRuns?: readonly AutoRunTiming[];
}

export interface PartnerTaskInput<T extends PartnerTaskSessionLike> {
  session: T;
  signals: PartnerTaskSignals;
  activityAtMs: number;
}

export interface ClassifiedPartnerTask<T extends PartnerTaskSessionLike> {
  session: T;
  status: PartnerTaskStatus;
  bucket: PartnerTaskBucket | null;
  inboxSection: TaskInboxSection | null;
  unreadDone: boolean;
  isRunning: boolean;
  isSidebarTask: boolean;
  activityAtMs: number;
}

export interface PartnerTasksSummary<T extends PartnerTaskSessionLike> {
  allTasks: ClassifiedPartnerTask<T>[];
  sidebarTasks: ClassifiedPartnerTask<T>[];
  inbox: ClassifiedPartnerTask<T>[];
  working: ClassifiedPartnerTask<T>[];
  snoozed: ClassifiedPartnerTask<T>[];
  archived: ClassifiedPartnerTask<T>[];
  channelTasks: ClassifiedPartnerTask<T>[];
  inboxCount: number;
  workingCount: number;
  snoozedCount: number;
  archivedCount: number;
  awaitingCount: number;
  errorCount: number;
  unreadDoneCount: number;
  unreadDoneKeys: string[];
}

export function partnerSessionIdentityKey(
  session: Pick<PartnerTaskSessionLike, 'id' | 'deviceLinkDeviceId'>,
): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
}

function partnerActiveTaskRank(
  item: Pick<ClassifiedPartnerTask<PartnerTaskSessionLike>, 'status' | 'unreadDone'>,
): number {
  if (item.status === 'awaiting' || item.status === 'error') return 0;
  if (item.status === 'running') return 1;
  if (item.unreadDone) return 2;
  return 3;
}

export function comparePartnerActiveTasks(
  a: Pick<ClassifiedPartnerTask<PartnerTaskSessionLike>, 'status' | 'unreadDone' | 'activityAtMs'>,
  b: Pick<ClassifiedPartnerTask<PartnerTaskSessionLike>, 'status' | 'unreadDone' | 'activityAtMs'>,
): number {
  const rankDiff = partnerActiveTaskRank(a) - partnerActiveTaskRank(b);
  if (rankDiff !== 0) return rankDiff;
  return b.activityAtMs - a.activityAtMs;
}

function archivedSortMs<T extends PartnerTaskSessionLike>(item: ClassifiedPartnerTask<T>): number {
  const archivedAt = Date.parse(item.session.archivedAt ?? '');
  return Number.isFinite(archivedAt) ? archivedAt : item.activityAtMs;
}

export function classifyPartnerTaskItem<T extends PartnerTaskSessionLike>(
  input: PartnerTaskInput<T>,
  nowMs: number,
): ClassifiedPartnerTask<T> {
  const { session, signals, activityAtMs } = input;
  const safeActivityAtMs = Number.isFinite(activityAtMs) ? activityAtMs : 0;

  const isAwaitingRaw = signals.hasPendingInteraction || session.orcaHasPendingQuestion === true;
  const hasInterruptedTurn = Boolean(
    session.interruptedTurnStartedAt && !session.autoContinuePending,
  );
  const hasErrorRaw = signals.hasError || hasInterruptedTurn;
  const isRunningRaw = signals.isRunning || session.autoContinuePending === true;

  const waiting = isAwaitingRaw || hasErrorRaw;
  const unreadRaw = !waiting && !isRunningRaw && signals.hasUnreadCompletion;

  const inboxSection = taskInboxSection(
    session,
    {
      waiting,
      running: isRunningRaw,
      unread: unreadRaw,
      teammate: !signals.groupAssistant && isTeammateInboxTask(session),
      following: signals.following,
      quietRun: signals.quietRun,
      projectMuted: signals.projectMuted,
      turnInboxPolicy: signals.turnInboxPolicy,
      autoRuns: signals.autoRuns,
    },
    nowMs,
  );
  if (inboxSection === null) {
    if (session.status === 'active' && isTeammateChannelTask(session) && Boolean(session.pinnedAt)) {
      return {
        session,
        status: 'pending',
        bucket: 'inbox',
        inboxSection: 'inbox',
        unreadDone: unreadRaw,
        isRunning: false,
        isSidebarTask: true,
        activityAtMs: safeActivityAtMs,
      };
    }
    return {
      session,
      status: null,
      bucket: null,
      inboxSection,
      unreadDone: false,
      isRunning: false,
      isSidebarTask: false,
      activityAtMs: safeActivityAtMs,
    };
  }

  if (inboxSection === 'snoozed') {
    return {
      session,
      status: 'snoozed',
      bucket: 'snoozed',
      inboxSection,
      unreadDone: false,
      isRunning: false,
      isSidebarTask: false,
      activityAtMs: safeActivityAtMs,
    };
  }

  if (inboxSection === 'archived') {
    return {
      session,
      status: 'done',
      bucket: 'archived',
      inboxSection,
      unreadDone: false,
      isRunning: false,
      isSidebarTask: false,
      activityAtMs: safeActivityAtMs,
    };
  }

  if (inboxSection === 'working') {
    return {
      session,
      status: 'running',
      bucket: 'working',
      inboxSection,
      unreadDone: false,
      isRunning: true,
      isSidebarTask: session.status === 'active',
      activityAtMs: safeActivityAtMs,
    };
  }

  const status: PartnerTaskStatus = isAwaitingRaw
    ? 'awaiting'
    : hasErrorRaw
      ? 'error'
      : 'pending';
  const unreadDone = status === 'pending' && unreadRaw;

  return {
    session,
    status,
    bucket: 'inbox',
    inboxSection,
    unreadDone,
    isRunning: false,
    isSidebarTask: session.status === 'active',
    activityAtMs: safeActivityAtMs,
  };
}

export function classifyPartnerTaskList<T extends PartnerTaskSessionLike>(
  entries: readonly PartnerTaskInput<T>[],
  nowMs: number,
  options?: { historyLimit?: number },
): PartnerTasksSummary<T> {
  const historyLimit = options?.historyLimit ?? Infinity;
  const inbox: ClassifiedPartnerTask<T>[] = [];
  const working: ClassifiedPartnerTask<T>[] = [];
  const snoozed: ClassifiedPartnerTask<T>[] = [];
  const archived: ClassifiedPartnerTask<T>[] = [];
  const unsectioned: ClassifiedPartnerTask<T>[] = [];

  for (const entry of entries) {
    if (entry.session.status === 'deleted' || !isTaskListSession(entry.session)) continue;
    const item = classifyPartnerTaskItem(entry, nowMs);
    if (item.bucket === 'inbox') inbox.push(item);
    else if (item.bucket === 'working') working.push(item);
    else if (item.bucket === 'snoozed') snoozed.push(item);
    else if (item.bucket === 'archived') archived.push(item);
    else unsectioned.push(item);
  }

  inbox.sort((a, b) => b.activityAtMs - a.activityAtMs);
  working.sort((a, b) => b.activityAtMs - a.activityAtMs);
  snoozed.sort((a, b) => taskSnoozeUntil(a.session) - taskSnoozeUntil(b.session));
  archived.sort((a, b) => archivedSortMs(b) - archivedSortMs(a));
  unsectioned.sort((a, b) => b.activityAtMs - a.activityAtMs);

  const recentArchived = Number.isFinite(historyLimit)
    ? archived.slice(0, historyLimit)
    : archived;
  const allTasks = [...inbox, ...working, ...snoozed, ...recentArchived, ...unsectioned];
  const channelTasks = allTasks
    .filter((item) => item.session.status === 'active' && isTeammateChannelTask(item.session))
    .sort((a, b) => b.activityAtMs - a.activityAtMs);
  const sidebarTasks = [...inbox, ...working]
    .filter((item) => item.isSidebarTask)
    .sort(comparePartnerActiveTasks);

  let awaitingCount = 0;
  let errorCount = 0;
  let unreadDoneCount = 0;
  const unreadDoneKeys: string[] = [];
  for (const item of inbox) {
    if (item.status === 'awaiting') awaitingCount += 1;
    else if (item.status === 'error') errorCount += 1;
    else if (item.unreadDone) {
      unreadDoneCount += 1;
      const endedAt = item.session.lastTurnEndedAt;
      const endedAtMs = typeof endedAt === 'number' ? endedAt : typeof endedAt === 'string' ? Date.parse(endedAt) : NaN;
      unreadDoneKeys.push(JSON.stringify([
        item.session.deviceLinkDeviceId ?? '', item.session.id,
        Number.isFinite(endedAtMs) ? endedAtMs : item.activityAtMs,
      ]));
    }
  }

  return {
    allTasks,
    sidebarTasks,
    inbox,
    working,
    snoozed,
    archived: recentArchived,
    channelTasks,
    inboxCount: inbox.length,
    workingCount: working.length,
    snoozedCount: snoozed.length,
    archivedCount: recentArchived.length,
    awaitingCount,
    errorCount,
    unreadDoneCount,
    unreadDoneKeys,
  };
}
