import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { TaskMoveBinding } from '@cindy/device-link';
import type { CreateScheduleInput, Schedule } from '@cindy/maker-scheduler';
import { GoalStorage } from '../../../../desktop/src/main/goal-host/storage.js';
import { TERMINAL_GOAL_STATUSES, type GoalState, type GoalStatusPayload } from '../../../../desktop/src/main/goal-host/types.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { scheduleToCamel } from '../../../../desktop/src/main/localDb/mapper.js';
import { schedules } from '../../../../desktop/src/main/localDb/schema.js';
import {
  MAX_MOVED_SCHEDULES, type RestoredBindings, type TaskMoveBindingsBundle,
} from '../../../../desktop/src/main/task-migration/moveBindingsBundle.js';
import {
  movedGoalMatches, movedScheduleSettle, readTaskMoveBindingBasis, type MovedScheduleAction, type TaskMoveBindingBasis,
} from '../../../../desktop/src/main/task-migration/moveBindingsBasisCore.js';
import {
  MOVED_AWAY_GOAL_REASON, MOVED_HERE_GOAL_REASON, movedGoalState, movedScheduleId, movedScheduleInput, packMoveBindings,
  sameMovedGoal, scheduleMoveBinding, scheduleStayReason,
} from '../../../../desktop/src/main/task-migration/moveBindingsCore.js';

export interface TaskBindingOwners {
  schedules: {
    restore(input: CreateScheduleInput, move: { id: string; paused: boolean; pendingFireAt?: number }, check: () => void): Promise<Schedule>;
    settle(id: string, decide: (current: Schedule | null) => MovedScheduleAction, check: () => void): Promise<'deleted' | 'paused' | 'kept'>;
  };
  goals: {
    get(sessionId: string, check: () => void): Promise<GoalStatusPayload | null>;
    importMoved(state: GoalState, check: () => void): Promise<boolean>;
    settle(sessionId: string, decide: (state: GoalState | null) => 'pause' | 'keep', reason: string,
      check: () => void): Promise<'paused' | 'kept'>;
    resume(sessionId: string, check: () => void): Promise<void>;
  };
}

export interface TaskBindings {
  shown: TaskMoveBinding[];
  bundle: TaskMoveBindingsBundle;
  basis: TaskMoveBindingBasis;
  movable: boolean;
}

export interface GoalBeforeStop {
  status: 'active' | 'usageLimited';
  objective: string;
  startedAt: number;
}

export function validGoalBeforeStop(value: unknown): value is GoalBeforeStop {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const goal = value as Record<string, unknown>;
  return Object.keys(goal).every(key => key === 'status' || key === 'objective' || key === 'startedAt') &&
    (goal.status === 'active' || goal.status === 'usageLimited') &&
    typeof goal.objective === 'string' && goal.objective.length > 0 && goal.objective.length <= 100_000 &&
    !goal.objective.includes('\0') &&
    Number.isSafeInteger(goal.startedAt) && (goal.startedAt as number) >= 0;
}

function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }

const validName = (name: unknown) => typeof name === 'string' && name.length <= 1024 && !name.includes('\0');

function refusedBinding(error: unknown) {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (code !== undefined) return code === 'INVALID_PARAMS' || code === 'NOT_FOUND';
  return error instanceof Error && /invalid|cron|timezone|not found/i.test(error.message);
}

function skipRefused(error: unknown, check: () => void) {
  check();
  if (!refusedBinding(error)) throw error;
}

export async function readTaskBindings(
  db: DbClient, sessionId: string, check: () => void, goalBeforeStop?: GoalBeforeStop,
): Promise<TaskBindings> {
  check();
  const rows = await db.drizzle.select().from(schedules)
    .where(and(eq(schedules.targetSessionId, sessionId), inArray(schedules.status, ['active', 'paused'])))
    .orderBy(schedules.id).limit(MAX_MOVED_SCHEDULES + 1);
  check();
  const goal = await new GoalStorage(() => db.drizzle).get(sessionId);
  check();
  const links = await db.queryOne<{ shared: number; im: number }>(
    `SELECT EXISTS(SELECT 1 FROM shared_task_events WHERE session_id = ? GROUP BY shared_task_id HAVING max(terminal) = 0) AS shared,
       EXISTS(SELECT 1 FROM im_bindings WHERE target_session_id = ?) AS im`, [sessionId, sessionId],
  );
  check();
  if (!links) conflict();
  const bound = rows.slice(0, MAX_MOVED_SCHEDULES).map(scheduleToCamel);
  const live = goal && !TERMINAL_GOAL_STATUSES.has(goal.status) ? goal : null;
  const { bundle, basis } = packMoveBindings(
    bound,
    live ? [{ sessionId, goal: live }] : [],
    live && goalBeforeStop && live.status === 'paused' && live.lastReason === 'paused: stopped by user' &&
      live.objective === goalBeforeStop.objective && live.startedAt === goalBeforeStop.startedAt
      ? () => goalBeforeStop.status : undefined,
  );
  const shown = bound.flatMap(schedule => {
    const binding = scheduleMoveBinding(schedule);
    return binding ? [binding] : [];
  });
  if (live) shown.push({ kind: 'goal', moves: true });
  if (links.shared) shown.push({ kind: 'share' });
  if (links.im) shown.push({ kind: 'im' });
  const movable = rows.length <= MAX_MOVED_SCHEDULES && !links.shared && !links.im &&
    bound.every(schedule => validName(schedule.name));
  return { shown, bundle, basis, movable };
}

export function hasBindings(bundle: TaskMoveBindingsBundle) {
  return bundle.schedules.length > 0 || bundle.goals.length > 0;
}

export function bindingsDigest(bundle: TaskMoveBindingsBundle) {
  return createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
}

export function readRestoredBindings(value: unknown, sourceSessionId: string, basis: TaskMoveBindingBasis): RestoredBindings {
  const ids = (list: unknown, max: number): list is string[] => Array.isArray(list) && list.length <= max &&
    new Set(list).size === list.length && list.every(id => typeof id === 'string' && /^[^\0]{1,128}$/.test(id));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => key !== 'schedules' && key !== 'goals')) conflict();
  const { schedules: moved, goals } = value as Record<string, unknown>;
  const movable = new Set(basis.schedules.flatMap(item => item.binding.moves ? [item.id] : []));
  if (!ids(moved, MAX_MOVED_SCHEDULES) || !ids(goals, 1) || moved.some(id => !movable.has(id)) ||
      goals.some(id => id !== sourceSessionId || !basis.goals.some(item => item.sessionId === id))) conflict();
  return { schedules: [...moved], goals: [...goals] };
}

export async function restoreTaskBindings(input: {
  db: DbClient; bundle: TaskMoveBindingsBundle; sourceSessionId: string; sessionId: string;
  folders: { from: string; to: string }; self: string; owners: TaskBindingOwners; check(): void;
}): Promise<RestoredBindings> {
  const { bundle, sourceSessionId, sessionId, owners, check } = input;
  const restored: RestoredBindings = { schedules: [], goals: [] };
  for (const moved of bundle.schedules) {
    check();
    if (moved.sessionId !== sourceSessionId || scheduleStayReason(moved.input)) continue;
    const id = movedScheduleId(sessionId, moved.id);
    try {
      const saved = await owners.schedules.restore(
        movedScheduleInput(moved.input as Record<string, unknown>, sessionId, input.folders, input.self),
        { id, paused: moved.paused, ...(moved.pendingFireAt !== undefined && { pendingFireAt: moved.pendingFireAt }) }, check);
      check();
      if (saved.id === id && saved.targetSessionId === sessionId) restored.schedules.push(moved.id);
    } catch (error) {
      skipRefused(error, check);
    }
  }
  for (const moved of bundle.goals) {
    check();
    if (moved.sessionId !== sourceSessionId) continue;
    try {
      const row = await input.db.queryOne<{ agentKind: string | null }>('SELECT agent_kind AS agentKind FROM sessions WHERE id = ?', [sessionId]);
      check();
      if (row?.agentKind !== 'acp') continue;
      const imported = await owners.goals.importMoved(movedGoalState(moved, sessionId, 'acp', Date.now()), check);
      check();
      if (imported || sameMovedGoal(await owners.goals.get(sessionId, check), moved)) restored.goals.push(moved.sessionId);
    } catch (error) {
      skipRefused(error, check);
    }
  }
  check();
  return restored;
}

export function movedGoalToResume(bundle: TaskMoveBindingsBundle | undefined, restored: RestoredBindings | undefined,
  sourceSessionId: string) {
  const goal = bundle?.goals.find(moved => moved.sessionId === sourceSessionId);
  return !!goal && !!restored?.goals.includes(goal.sessionId) && (goal.status === 'active' || goal.status === 'usageLimited');
}

export async function resumeMovedGoal(input: {
  bundle: TaskMoveBindingsBundle | undefined; restored: RestoredBindings | undefined; sourceSessionId: string;
  sessionId: string; owners: TaskBindingOwners; check(): void;
}) {
  if (!movedGoalToResume(input.bundle, input.restored, input.sourceSessionId)) return;
  input.check();
  const current = await input.owners.goals.get(input.sessionId, input.check);
  input.check();
  if (current?.status === 'paused' && current.lastReason === MOVED_HERE_GOAL_REASON) await input.owners.goals.resume(input.sessionId, input.check);
  input.check();
}

export function readBindingBasis(value: unknown, sessionId: string) {
  const basis = readTaskMoveBindingBasis(value);
  if (!basis || basis.goals.some(item => item.sessionId !== sessionId) || basis.schedules.length > MAX_MOVED_SCHEDULES) conflict();
  return basis;
}

export async function settleTaskBindings(input: {
  sessionId: string; basis: TaskMoveBindingBasis; restored: RestoredBindings | undefined;
  owners: TaskBindingOwners; check(): void;
}) {
  const { owners, check, sessionId } = input;
  const basis = readBindingBasis(input.basis, sessionId);
  const arrived = new Set(input.restored?.schedules ?? []);
  const goalArrived = !!input.restored?.goals.includes(sessionId);
  const moved: TaskMoveBinding[] = [];
  const paused: TaskMoveBinding[] = [];
  for (const item of basis.schedules) {
    check();
    const there = !!item.binding.moves && arrived.has(item.id);
    let view: ReturnType<typeof movedScheduleSettle>['view'] = null;
    try {
      await owners.schedules.settle(item.id, current => {
        check();
        const verdict = movedScheduleSettle(current, item, there);
        view = verdict.view;
        return verdict.action;
      }, check);
    } catch (error) {
      skipRefused(error, check);
      continue;
    }
    check();
    const { moves: _moves, ...stays } = item.binding;
    if (view === 'moved') moved.push(item.binding);
    else if (view === 'paused') paused.push(item.binding.moves ? { ...stays, reason: 'failed' } : stays);
  }
  for (const item of basis.goals) {
    check();
    let matched = false;
    try {
      await owners.goals.settle(sessionId, state => {
        check();
        matched = movedGoalMatches(state, item);
        return matched && state?.status !== 'paused' ? 'pause' : 'keep';
      }, MOVED_AWAY_GOAL_REASON, check);
    } catch (error) {
      skipRefused(error, check);
      continue;
    }
    check();
    if (!matched) continue;
    if (goalArrived) moved.push({ kind: 'goal', moves: true });
    else paused.push({ kind: 'goal', reason: 'failed' });
  }
  check();
  return { moved, paused };
}
