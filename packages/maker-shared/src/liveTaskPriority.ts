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
  userSendAt?: string | null;
  lastActivityAt?: string | null;
  inboxHandledAt?: string | null;
  imInboxBound?: boolean;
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

export function taskInboxSection(
  task: TaskInboxState,
  signals: Pick<LiveTaskPrioritySignals, 'waiting' | 'running'> & {
    unread?: boolean;
    following?: boolean;
    quietRun?: boolean;
    teammate?: boolean;
    projectMuted?: boolean;
    turnInboxPolicy?: TurnInboxPolicy;
  },
  nowMs: number,
): TaskInboxSection | null {
  if (task.status === 'archived') return 'archived';
  if (taskSnoozeUntil(task) > nowMs) return 'snoozed';
  if (signals.waiting) return 'inbox';
  if (signals.running) return 'working';
  const turnInboxPolicy = signals.turnInboxPolicy ?? parseTurnInboxPolicy(task.lastTurnInboxPolicy);
  if (signals.teammate || turnInboxPolicy === 'silent' ||
      (signals.projectMuted && turnInboxPolicy !== 'notify')) return null;
  if (signals.unread) return 'inbox';
  if (isHandledImTask(task)) return 'archived';
  if (signals.quietRun) return 'working';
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
