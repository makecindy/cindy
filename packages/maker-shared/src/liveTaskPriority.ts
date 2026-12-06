/**
 * 侧栏 / 首页「按优先级」与灵动岛活任务共用的档位。
 *
 * waiting(等你处理,含出错) > unread(完成未读) > running > rest。
 * 同一任务同时有旧完成未读和当前轮 running 时按 running:当前轮状态优先,
 * 避免任务视觉上已经运行中、排序却仍占着上一轮 unread 档。
 * 数字越小越靠前,对齐 Codex 侧栏(waiting:0 / unread:1 / active:2 / idle:3)。
 *
 * 灵动岛不展示 rest;它自己的短暂置顶 / 展开钉住顺序叠在这把尺子外面。
 */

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
  /** The task list's activity clock: it moves only when something new is shown to the user (a result, a notified or failed automation round, a send); quiet rounds leave it. */
  lastActivityAt?: string | null;
  /**
   * Host time of the last inbox Done on a task that stays open (active automation or pin).
   * null: never handled. Missing (`undefined`): the task's host predates this field, so reading
   * settles the task as it used to.
   */
  inboxHandledAt?: string | null;
}

/**
 * Whether the user has clicked Done since the task last showed something new. Only tasks that
 * Done keeps open (bound to an active automation, or pinned) need this: everything else leaves
 * Pending by being archived. Reading alone never settles a task (2026-12-05 user decision).
 */
export function taskInboxHandled(task: TaskInboxState): boolean {
  if (task.inboxHandledAt === undefined) return true;
  const handled = Date.parse(task.inboxHandledAt ?? '');
  if (!Number.isFinite(handled)) return false;
  const shown = Date.parse(task.lastActivityAt ?? task.userSendAt ?? '');
  return !Number.isFinite(shown) || handled >= shown;
}

/**
 * Whether the inbox keeps a task with its teammate (the `teammate` signal below): the teammate's own
 * conversations (channels, groups, routine runs) and the tasks in its own project. A task a teammate
 * opened in another project is the owner's work like any other and goes to Pending with its result
 * (2026-11-22: owner-opened and teammate-opened work should both come back to be finished).
 * Desktop and phone share this one test.
 */
export function isTeammateOwnInboxTask(session: {
  source?: unknown;
  companion?: { role?: unknown } | null;
  projectDir?: string | null;
  workingDir?: string | null;
}): boolean {
  const role = session.companion?.role;
  return (session.source === 'bot' && (role === 'routine' || role === 'channel' || role === 'group'))
    || isTeammateProjectPath(sessionProjectDirectory(session));
}

/**
 * Sections follow whose turn it is. Reading never settles a task: once in Pending, it leaves
 * only when the user clicks Done (or snoozes it), 2026-12-05 user decision. A task bound to an
 * active automation (any kind; 2026-11-18 user decision, replacing PR follow-ups only) is in
 * working while it waits for the next round: Done there only marks the round handled
 * (`inboxHandledAt`), so its worktree is not recycled and rebuilt every round. Anything new
 * shown afterwards (a result, a notified or failed round, a reply) brings it back to Pending
 * until Done again. A pinned task Done keeps open behaves the same, leaving to Pinned instead.
 * A quiet automation round in flight (`quietRun`) stays in working without settling anything.
 * A teammate's task is listed only while it needs the user (a question, a permission or an
 * error: Pending) or runs (Working); otherwise it stays with the teammate and the inbox
 * leaves it out (null), so idle teammate tasks never pile up (2026-11-18 user decision).
 * Tasks the user completed or snoozed keep those sections.
 */
export function taskInboxSection(
  task: TaskInboxState,
  signals: Pick<LiveTaskPrioritySignals, 'waiting' | 'running'> & {
    unread?: boolean;
    /** Bound to an active automation (or an Orca lead whose active worker is). */
    following?: boolean;
    /** A silent automation round is starting or settling on this task outside `running`. */
    quietRun?: boolean;
    /** The teammate's own conversation or a task in its project (`isTeammateOwnInboxTask`); narrower than the task list's teammate filter. */
    teammate?: boolean;
    /** Project-level Do-Not-Disturb (Plan B): idle/normally-completed tasks stay inside their project, outside Inbox Pending; errors and pending interactions still surface in Pending. */
    projectMuted?: boolean;
    turnInboxPolicy?: 'silent' | 'notify';
  },
  nowMs: number,
): TaskInboxSection | null {
  if (task.status === 'archived') return 'archived';
  if (taskSnoozeUntil(task) > nowMs) return 'snoozed';
  if (signals.waiting) return 'inbox';
  if (signals.running) return 'working';
  if (signals.teammate || signals.turnInboxPolicy === 'silent' ||
      (signals.projectMuted && signals.turnInboxPolicy !== 'notify')) return null;
  if (signals.unread) return 'inbox';
  if (signals.quietRun) return 'working';
  if (signals.following) return taskInboxHandled(task) ? 'working' : 'inbox';
  // A handled, idle pinned task remains accessible in Pinned.
  if (task.pinnedAt) return taskInboxHandled(task) ? null : 'inbox';
  return 'inbox';
}

/**
 * Signals for taskInboxSection. The viewed task keeps a held unread / waiting rank until the
 * user leaves it, but running always comes from the natural rank: a task that finishes while
 * open must leave working at once instead of staying there until another task is opened.
 */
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

/** Reserved ISO value so older inbox clients still classify the task as snoozed. */
export const INDEFINITE_SNOOZE_UNTIL = '9999-12-31T23:59:59.999Z';

/** A new input (including an automation trigger) returns the task to its live section. */
export function taskSnoozeUntil(task: TaskInboxState): number {
  const until = Date.parse(task.snoozedUntil ?? '');
  const at = Date.parse(task.snoozedAt ?? '');
  const sent = Date.parse(task.userSendAt ?? '');
  if (!Number.isFinite(until) || (Number.isFinite(at) && sent > at)) return 0;
  return task.snoozedUntil === INDEFINITE_SNOOZE_UNTIL ? Infinity : until;
}
