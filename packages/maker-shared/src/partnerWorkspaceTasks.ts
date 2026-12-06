/**
 * Cross-platform partner workspace task classification & Inbox bucketing
 * shared between Desktop (`useBotWorkspaceData`) and Mobile (`teammateWorkspaceTasks` / `CompanionGlanceSheet`).
 *
 * Single source of truth for:
 * - Visual status priority: `awaiting` > `error` > `running` > `planned` > `done`
 * - Settled gating: archived and snoozed tasks never surface in `needsYou`, `inProgress`,
 *   `unreadDoneCount`, or `sidebarTasks` (preventing ghost attention dots and Inbox drift)
 * - Shared Inbox rules via `taskInboxSection` + `isTeammateOwnInboxTask` (including optional
 *   `following`, `quietRun`, `projectMuted`, and `turnInboxPolicy` signals)
 */
import {
  isTeammateOwnInboxTask,
  taskInboxSection,
  type TaskInboxSection,
  type TaskInboxState,
} from './liveTaskPriority';

export type PartnerTaskStatus = 'awaiting' | 'error' | 'running' | 'planned' | 'done';
export type PartnerTaskBucket = 'needsYou' | 'inProgress' | 'planned' | 'done';

export interface PartnerTaskSessionLike extends TaskInboxState {
  id: string;
  deviceLinkDeviceId?: string | null;
  orcaRole?: string | null;
  source?: unknown;
  companion?: { id?: string; role?: unknown; taskProjectDir?: string } | null;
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
}

export interface PartnerTaskSignals {
  hasPendingInteraction: boolean;
  hasError: boolean;
  isRunning: boolean;
  /** Unread completion marker (ignored when awaiting/error/running/archived/snoozed). */
  hasUnreadCompletion: boolean;
  following?: boolean;
  quietRun?: boolean;
  projectMuted?: boolean;
  turnInboxPolicy?: 'silent' | 'notify';
}

export interface PartnerTaskInput<T extends PartnerTaskSessionLike> {
  session: T;
  signals: PartnerTaskSignals;
  activityAtMs: number;
}

export interface ClassifiedPartnerTask<T extends PartnerTaskSessionLike> {
  session: T;
  status: PartnerTaskStatus;
  bucket: PartnerTaskBucket;
  inboxSection: TaskInboxSection | null;
  unreadDone: boolean;
  isRunning: boolean;
  isSidebarTask: boolean;
  activityAtMs: number;
}

export interface PartnerTasksSummary<T extends PartnerTaskSessionLike> {
  allTasks: ClassifiedPartnerTask<T>[];
  /** Active sidebar / home nested tasks (待处理 + 进行中 + 未读完成; 已处理/已暂缓/已归档自动退场). */
  sidebarTasks: ClassifiedPartnerTask<T>[];
  needsYou: ClassifiedPartnerTask<T>[];
  inProgress: ClassifiedPartnerTask<T>[];
  planned: ClassifiedPartnerTask<T>[];
  done: ClassifiedPartnerTask<T>[];
  needsYouCount: number;
  inProgressCount: number;
  plannedCount: number;
  doneCount: number;
  unreadDoneCount: number;
}

export function partnerSessionIdentityKey(
  session: Pick<PartnerTaskSessionLike, 'id' | 'deviceLinkDeviceId'>,
): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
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

  const provisionalStatus: PartnerTaskStatus = isAwaitingRaw
    ? 'awaiting'
    : hasErrorRaw
      ? 'error'
      : isRunningRaw
        ? 'running'
        : 'done';

  const provisionalUnreadDone =
    provisionalStatus === 'done' && signals.hasUnreadCompletion;

  const inboxSection = taskInboxSection(
    session,
    {
      waiting: provisionalStatus === 'awaiting' || provisionalStatus === 'error',
      running: provisionalStatus === 'running',
      unread: provisionalUnreadDone,
      teammate: isTeammateOwnInboxTask(session),
      following: signals.following,
      quietRun: signals.quietRun,
      projectMuted: signals.projectMuted,
      turnInboxPolicy: signals.turnInboxPolicy,
    },
    nowMs,
  );

  // Archived or snoozed tasks are explicitly settled by the user: never surface them
  // in active attention buckets, unread counts, or sidebar nested rows.
  const isSettled =
    session.status === 'archived' ||
    inboxSection === 'archived' ||
    inboxSection === 'snoozed';

  if (isSettled) {
    return {
      session,
      status: 'done',
      bucket: 'done',
      inboxSection,
      unreadDone: false,
      isRunning: false,
      isSidebarTask: false,
      activityAtMs: safeActivityAtMs,
    };
  }

  const hasObservedUsage =
    typeof session.totalTokenUsage === 'number' && session.totalTokenUsage > 0;
  const isUnstartedDraft =
    provisionalStatus === 'done' &&
    !provisionalUnreadDone &&
    !hasObservedUsage &&
    session.status === 'active' &&
    !session.userSendAt &&
    !session.lastTurnEndedAt &&
    !session.archivedAt &&
    !session.inboxHandledAt &&
    !session.lastActivityAt;

  const status: PartnerTaskStatus = isUnstartedDraft ? 'planned' : provisionalStatus;
  const bucket: PartnerTaskBucket =
    status === 'awaiting' || status === 'error'
      ? 'needsYou'
      : status === 'running'
        ? 'inProgress'
        : status === 'planned'
          ? 'planned'
          : 'done';
  const unreadDone = status === 'done' && provisionalUnreadDone;
  const isRunning = status === 'running';
  const isSidebarTask =
    session.status === 'active' &&
    (inboxSection === 'inbox' || inboxSection === 'working' || unreadDone);

  return {
    session,
    status,
    bucket,
    inboxSection,
    unreadDone,
    isRunning,
    isSidebarTask,
    activityAtMs: safeActivityAtMs,
  };
}

export function classifyPartnerTaskList<T extends PartnerTaskSessionLike>(
  entries: readonly PartnerTaskInput<T>[],
  nowMs: number,
  options?: { historyLimit?: number },
): PartnerTasksSummary<T> {
  const historyLimit = options?.historyLimit ?? Infinity;
  const needsYou: ClassifiedPartnerTask<T>[] = [];
  const inProgress: ClassifiedPartnerTask<T>[] = [];
  const planned: ClassifiedPartnerTask<T>[] = [];
  const done: ClassifiedPartnerTask<T>[] = [];

  for (const entry of entries) {
    if (entry.session.status === 'deleted' || entry.session.orcaRole === 'worker') continue;
    const item = classifyPartnerTaskItem(entry, nowMs);
    if (item.bucket === 'needsYou') needsYou.push(item);
    else if (item.bucket === 'inProgress') inProgress.push(item);
    else if (item.bucket === 'planned') planned.push(item);
    else done.push(item);
  }

  needsYou.sort((a, b) => {
    const aErr = a.status === 'error' ? 1 : 0;
    const bErr = b.status === 'error' ? 1 : 0;
    if (aErr !== bErr) return bErr - aErr;
    return b.activityAtMs - a.activityAtMs;
  });
  inProgress.sort((a, b) => b.activityAtMs - a.activityAtMs);
  planned.sort((a, b) => b.activityAtMs - a.activityAtMs);
  done.sort((a, b) => {
    const aUnread = a.unreadDone ? 1 : 0;
    const bUnread = b.unreadDone ? 1 : 0;
    if (aUnread !== bUnread) return bUnread - aUnread;
    return b.activityAtMs - a.activityAtMs;
  });

  const history = done.filter((item) => !item.unreadDone && item.inboxSection !== 'inbox');
  const omitted = Number.isFinite(historyLimit) ? new Set(history.slice(historyLimit)) : null;
  const recentDone = omitted ? done.filter((item) => !omitted.has(item)) : done;
  const allTasks = [...needsYou, ...inProgress, ...planned, ...recentDone];
  const sidebarTasks = allTasks.filter((item) => item.isSidebarTask);
  const unreadDoneCount = recentDone.filter((item) => item.unreadDone).length;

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
