/**
 * Cross-platform partner workspace task classification & Inbox bucketing
 * shared between Desktop (`useBotWorkspaceData`) and Mobile (`teammateWorkspaceTasks` / `CompanionGlanceSheet`).
 *
 * Strictly aligned with Cindy's native Inbox (`taskInboxSection`) — zero invented buckets or rules:
 * - Four Inbox buckets: `inbox` (待处理) / `working` (进行中) / `snoozed` (稍后处理) / `archived` (已处理)
 * - Sidebar / Home nested tasks: strictly the two live Inbox buckets (`inbox` + `working`)
 * - Settled tasks (`snoozed` / `archived` / idle teammate-own `null`) never surface in nested rows
 *   or active attention dots
 */
import {
  isTeammateOwnInboxTask,
  taskInboxSection,
  taskSnoozeUntil,
  type TaskInboxSection,
  type TaskInboxState,
} from './liveTaskPriority';

export type PartnerTaskStatus = 'awaiting' | 'error' | 'running' | 'pending' | 'snoozed' | 'done';
export type PartnerTaskBucket = TaskInboxSection;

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
  /** Live sidebar / home nested tasks: strictly Inbox `inbox` (待处理) + `working` (进行中). */
  sidebarTasks: ClassifiedPartnerTask<T>[];
  inbox: ClassifiedPartnerTask<T>[];
  working: ClassifiedPartnerTask<T>[];
  snoozed: ClassifiedPartnerTask<T>[];
  archived: ClassifiedPartnerTask<T>[];
  inboxCount: number;
  workingCount: number;
  snoozedCount: number;
  archivedCount: number;
  awaitingCount: number;
  errorCount: number;
  unreadDoneCount: number;
}

export function partnerSessionIdentityKey(
  session: Pick<PartnerTaskSessionLike, 'id' | 'deviceLinkDeviceId'>,
): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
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
      teammate: isTeammateOwnInboxTask(session),
      following: signals.following,
      quietRun: signals.quietRun,
      projectMuted: signals.projectMuted,
      turnInboxPolicy: signals.turnInboxPolicy,
    },
    nowMs,
  );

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

  if (session.status === 'archived' || inboxSection === 'archived' || inboxSection === null) {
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

  // inboxSection === 'inbox' (待处理)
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

  for (const entry of entries) {
    if (entry.session.status === 'deleted' || entry.session.orcaRole === 'worker') continue;
    const item = classifyPartnerTaskItem(entry, nowMs);
    if (item.bucket === 'inbox') inbox.push(item);
    else if (item.bucket === 'working') working.push(item);
    else if (item.bucket === 'snoozed') snoozed.push(item);
    else archived.push(item);
  }

  // Match TaskInbox / Mobile Inbox ordering strictly:
  // - inbox & working: newest activity first
  // - snoozed: soonest wake-up first
  // - archived: newest handle/activity time first
  inbox.sort((a, b) => b.activityAtMs - a.activityAtMs);
  working.sort((a, b) => b.activityAtMs - a.activityAtMs);
  snoozed.sort((a, b) => taskSnoozeUntil(a.session) - taskSnoozeUntil(b.session));
  archived.sort((a, b) => archivedSortMs(b) - archivedSortMs(a));

  const recentArchived = Number.isFinite(historyLimit)
    ? archived.slice(0, historyLimit)
    : archived;
  const allTasks = [...inbox, ...working, ...snoozed, ...recentArchived];
  const sidebarTasks = [...inbox, ...working].filter((item) => item.isSidebarTask);

  let awaitingCount = 0;
  let errorCount = 0;
  let unreadDoneCount = 0;
  for (const item of inbox) {
    if (item.status === 'awaiting') awaitingCount += 1;
    else if (item.status === 'error') errorCount += 1;
    else if (item.unreadDone) unreadDoneCount += 1;
  }

  return {
    allTasks,
    sidebarTasks,
    inbox,
    working,
    snoozed,
    archived: recentArchived,
    inboxCount: inbox.length,
    workingCount: working.length,
    snoozedCount: snoozed.length,
    archivedCount: recentArchived.length,
    awaitingCount,
    errorCount,
    unreadDoneCount,
  };
}
