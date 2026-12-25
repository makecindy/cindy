import { isTeammateProjectPath } from './teammateProject';
import { sessionProjectDirectory } from './worktreePaths';

export const LIVE_TASK_PRIORITY = {
  waiting: 0,
  unread: 1,
  running: 2,
  rest: 3,
} as const;

export type LiveTaskPriorityRank = (typeof LIVE_TASK_PRIORITY)[keyof typeof LIVE_TASK_PRIORITY];

export interface LiveTaskPrioritySignals {
  waiting: boolean;
  unread: boolean;
  running: boolean;
}

export function liveTaskPriorityRank(signals: LiveTaskPrioritySignals): LiveTaskPriorityRank {
  if (signals.waiting) return LIVE_TASK_PRIORITY.waiting;
  if (signals.unread && !signals.running) return LIVE_TASK_PRIORITY.unread;
  if (signals.running) return LIVE_TASK_PRIORITY.running;
  return LIVE_TASK_PRIORITY.rest;
}


export type TaskInboxSection = 'inbox' | 'working' | 'snoozed' | 'archived';

export interface TaskInboxState {
  pinnedAt?: string | null;
  status?: string;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  createdAt?: string | null;
  userSendAt?: string | null;
  lastActivityAt?: string | null;
  inboxHandledAt?: string | null;
  imInboxBound?: boolean;
  worktreePath?: string | null;
  orcaRole?: string | null;
  lastTurnInboxPolicy?: TurnInboxPolicy | null;
}

export type TurnInboxPolicy = 'silent' | 'notify';

export function parseTurnInboxPolicy(value: unknown): TurnInboxPolicy | null {
  return value === 'silent' || value === 'notify' ? value : null;
}

export function taskInboxHandled(task: TaskInboxState): boolean {
  if (task.inboxHandledAt === undefined) return true;
  const handled = Date.parse(task.inboxHandledAt ?? '');
  if (!Number.isFinite(handled)) return false;
  const shown = Date.parse(task.lastActivityAt ?? task.userSendAt ?? '');
  return !Number.isFinite(shown) || handled >= shown;
}

export function isHandledImTask(task: TaskInboxState): boolean {
  return task.status === 'active' && task.imInboxBound === true && !!task.inboxHandledAt && taskInboxHandled(task);
}

export function isHandledWorktreeTask(task: TaskInboxState): boolean {
  return (
    task.status === 'active' &&
    Boolean(task.worktreePath?.trim()) &&
    parseTurnInboxPolicy(task.lastTurnInboxPolicy) === 'silent' &&
    !!task.inboxHandledAt &&
    taskInboxHandled(task)
  );
}

export function isHandledCompletedTask(task: TaskInboxState): boolean {
  return isHandledImTask(task) || isHandledWorktreeTask(task);
}

export interface AutoRunTiming {
  nextFireAt?: number | null;
}

export const AUTO_RUN_HOLD_WINDOW_MS = 10 * 60_000;
export const AUTO_RUN_START_GRACE_MS = 60_000;
export const AUTO_RUN_TIMING_SYNC_MS = 30_000;

export function isTimedAutoRun(schedule: { status?: unknown; manual?: unknown }): boolean {
  return schedule.status === 'active' && schedule.manual !== true;
}

export function autoRunHoldUntil(
  task: Pick<TaskInboxState, 'lastActivityAt' | 'userSendAt'>,
  autoRuns: readonly AutoRunTiming[] | undefined,
): number {
  if (!autoRuns?.length) return 0;
  const deliveredAt = Date.parse(task.lastActivityAt ?? task.userSendAt ?? '');
  if (!Number.isFinite(deliveredAt)) return 0;
  let until = 0;
  for (const { nextFireAt } of autoRuns) {
    const next = nextFireAt ?? 0;
    if (next > deliveredAt + AUTO_RUN_HOLD_WINDOW_MS) continue;
    until = Math.max(until, next > deliveredAt
      ? next + AUTO_RUN_START_GRACE_MS
      : deliveredAt + AUTO_RUN_TIMING_SYNC_MS);
  }
  return until;
}

export function parseAutoRunStartedAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function isAutoRunInBackground(
  task: Pick<TaskInboxState, 'createdAt' | 'lastActivityAt' | 'userSendAt' | 'orcaRole'>,
  autoRunStartedAtMs: number | undefined,
): boolean {
  if (autoRunStartedAtMs === undefined || task.orcaRole === 'lead') return false;
  const shownAt = [task.lastActivityAt, task.userSendAt]
    .map((at) => Date.parse(at ?? ''))
    .filter(Number.isFinite);
  const settledAt = shownAt.length > 0 ? Math.max(...shownAt) : Date.parse(task.createdAt ?? '');
  return autoRunStartedAtMs > settledAt + AUTO_RUN_HOLD_WINDOW_MS + AUTO_RUN_START_GRACE_MS;
}

export function taskInboxWakeAt(
  task: TaskInboxState,
  autoRuns: readonly AutoRunTiming[] | undefined,
  nowMs: number,
): number {
  return Math.min(...[taskSnoozeUntil(task), autoRunHoldUntil(task, autoRuns)].filter((at) => at > nowMs));
}

export interface TeammateInboxTaskSession {
  source?: unknown;
  companion?: { role?: unknown } | null;
  projectDir?: string | null;
  workingDir?: string | null;
  lastUserMessageOrigin?: unknown;
}

export function isAutomaticInputOriginKind(kind: unknown): boolean {
  return kind === 'scheduler' || kind === 'goal' || kind === 'orca' || kind === 'session';
}

export function isManualSchedulerContinuation(session: TeammateInboxTaskSession): boolean {
  return session.source === 'scheduler'
    && typeof session.lastUserMessageOrigin === 'string'
    && !isAutomaticInputOriginKind(session.lastUserMessageOrigin);
}

export function isTeammateOwnInboxTask(session: TeammateInboxTaskSession): boolean {
  const role = session.companion?.role;
  return (session.source === 'bot' && (role === 'routine' || role === 'channel' || role === 'group'))
    || (session.source === 'scheduler' && isTeammateProjectPath(sessionProjectDirectory(session)));
}

export function isTeammateInboxTask(session: TeammateInboxTaskSession): boolean {
  return isTeammateOwnInboxTask(session) && !isManualSchedulerContinuation(session);
}

export interface TaskInboxSignals extends Pick<LiveTaskPrioritySignals, 'waiting' | 'running'> {
  unread?: boolean;
  following?: boolean;
  quietRun?: boolean;
  autoRunStartedAtMs?: number;
  teammate?: boolean;
  projectMuted?: boolean;
  turnInboxPolicy?: TurnInboxPolicy;
  autoRuns?: readonly AutoRunTiming[];
}

export function taskInboxSection(
  task: TaskInboxState,
  signals: TaskInboxSignals,
  nowMs: number,
): TaskInboxSection | null {
  if (task.status === 'archived') return 'archived';
  if (taskSnoozeUntil(task) > nowMs) return 'snoozed';
  if (signals.waiting) return 'inbox';
  const inBackground = isAutoRunInBackground(task, signals.autoRunStartedAtMs);
  if (signals.running && !inBackground) return 'working';
  const section = settledTaskInboxSection(task, inBackground ? { ...signals, quietRun: false } : signals, nowMs);
  return signals.running && section !== 'inbox' ? 'working' : section;
}

function settledTaskInboxSection(
  task: TaskInboxState,
  signals: TaskInboxSignals,
  nowMs: number,
): TaskInboxSection | null {
  if (signals.teammate) return null;
  const turnInboxPolicy = signals.turnInboxPolicy ?? parseTurnInboxPolicy(task.lastTurnInboxPolicy);
  if (turnInboxPolicy === 'silent' && !signals.following && isHandledWorktreeTask(task)) return 'archived';
  const held = turnInboxPolicy !== 'notify' && autoRunHoldUntil(task, signals.autoRuns) > nowMs;
  if (turnInboxPolicy === 'silent') {
    const activityAt = Date.parse(task.lastActivityAt ?? '');
    if (!Number.isFinite(activityAt) || (task.userSendAt && activityAt <= Date.parse(task.userSendAt))) return null;
    if (taskInboxHandled(task)) return null;
    return held ? 'working' : 'inbox';
  }
  if (signals.projectMuted && turnInboxPolicy !== 'notify') return null;
  if (signals.unread) return held ? 'working' : 'inbox';
  if (isHandledImTask(task)) return 'archived';
  if (signals.quietRun || held) return 'working';
  if (signals.following) return taskInboxHandled(task) ? 'working' : 'inbox';
  if (task.pinnedAt) return taskInboxHandled(task) ? null : 'inbox';
  return 'inbox';
}

export function taskInboxSignalsFromRank(
  viewedRank: number,
  naturalRank: number,
): Pick<LiveTaskPrioritySignals, 'waiting' | 'unread' | 'running'> {
  return {
    waiting: viewedRank === LIVE_TASK_PRIORITY.waiting,
    unread: viewedRank === LIVE_TASK_PRIORITY.unread,
    running: naturalRank === LIVE_TASK_PRIORITY.running,
  };
}

export const INDEFINITE_SNOOZE_UNTIL = '9999-12-31T23:59:59.999Z';

export function taskSnoozeUntil(task: TaskInboxState): number {
  const rawUntil = task.snoozedUntil;
  if (!rawUntil) return 0;
  const until = rawUntil === INDEFINITE_SNOOZE_UNTIL ? Infinity : Date.parse(rawUntil);
  if (until !== Infinity && !Number.isFinite(until)) return 0;
  if (task.snoozedAt && task.userSendAt) {
    const at = Date.parse(task.snoozedAt);
    if (Number.isFinite(at) && Date.parse(task.userSendAt) > at) return 0;
  }
  return until;
}
