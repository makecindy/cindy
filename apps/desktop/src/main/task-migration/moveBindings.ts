import { currentDeviceOperation } from '../commands/remoteTaskCommandsCore.js';
import type { TaskMoveBinding } from '@cindy/device-link';
import type { Schedule } from '@cindy/maker-scheduler';
import {
  type MovedGoal,
  type MovedBindingTarget,
  type RestoredBindings,
  type TaskMoveBindingsBundle,
} from './moveBindingsBundle';
import {
  movedGoalMatches,
  movedScheduleSettle,
  readTaskMoveBindingBasis,
  type TaskMoveBindingBasis,
} from './moveBindingsBasisCore';
import {
  MOVED_AWAY_GOAL_REASON,
  MOVED_HERE_GOAL_REASON,
  boundSchedule,
  movedGoalState,
  movedScheduleId,
  movedScheduleInput,
  packMoveBindings,
  sameMovedGoal,
  scheduleMoveBinding,
  scheduleStayReason,
} from './moveBindingsCore';
import { getDbClient } from '../localDb/client/current';
import { scheduleHostAccess, pauseScheduleClearingUnread } from '../maker-ipc/schedule';
import { getGoalController } from '../goal-host';
import { TERMINAL_GOAL_STATUSES, type GoalStatusPayload } from '../goal-host/types';
import { bindingStore, executeDetach } from '../im/binding';
import { getImOrchestrator } from '../im/shared/orchestrator';
import { taskMoveImNotice } from '../im/shared/taskMoveNotice';
import { hasOfficialBoundTask } from '../hook-control/taskCards';
import { closeSharedTaskForTask } from '../device-link/sharedTaskRuntime';
import { getSelfDeviceId } from '../device-link';
import { createLogger } from '../logger';

const log = createLogger('task-migration');

async function boundSchedules(sessionIds: string[]): Promise<Schedule[]> {
  const ids = new Set(sessionIds);
  return (await scheduleHostAccess.list().catch(() => [] as Schedule[])).filter(
    (schedule) => boundSchedule(schedule, ids),
  );
}

async function liveGoal(sessionId: string) {
  const goal = await getGoalController()
    ?.getStatus(sessionId)
    .catch(() => null);
  return goal && !TERMINAL_GOAL_STATUSES.has(goal.status) ? goal : null;
}

interface Found {
  binding: TaskMoveBinding;
  scheduleId?: string;
  goalSessionId?: string;
  pause?: () => Promise<unknown>;
}

async function find(sessionIds: string[], assertCurrent?: () => void): Promise<Found[]> {
  const found: Found[] = [];
  for (const schedule of await boundSchedules(sessionIds)) {
    const binding = scheduleMoveBinding(schedule);
    if (!binding) continue;
    const reason = scheduleStayReason(schedule);
    found.push({
      binding,
      scheduleId: schedule.id,
      ...(reason === 'teammate' || schedule.status !== 'active'
        ? {}
        : { pause: () => pauseScheduleClearingUnread(schedule.id) }),
    });
  }
  const db = getDbClient();
  for (const sessionId of sessionIds) {
    const goal = await liveGoal(sessionId);
    if (goal)
      found.push({
        binding: { kind: 'goal', moves: true },
        goalSessionId: sessionId,
        pause: () =>
          goal.status === 'paused'
            ? Promise.resolve()
            : (getGoalController()?.pauseGoal(sessionId, MOVED_AWAY_GOAL_REASON) ?? Promise.resolve()),
      });
    const shared = await db.query<{ id: string }>(
      'SELECT shared_task_id AS id FROM shared_task_events WHERE session_id = ? GROUP BY shared_task_id HAVING max(terminal) = 0',
      [sessionId],
    );
    if (shared.length)
      found.push({
        binding: { kind: 'share' },
        pause: () => closeSharedTaskForTask(sessionId, db),
      });
    const identity = bindingStore.findByTarget(sessionId);
    if (identity)
      found.push({
        binding: { kind: 'im' },
        pause: async () => {
          const { wasAttached } = assertCurrent
            ? await executeDetach(identity, 'desktop-revoke', assertCurrent)
            : await executeDetach(identity, 'desktop-revoke');
          assertCurrent?.();
          const notice = wasAttached ? taskMoveImNotice(sessionId) : null;
          const im = notice ? getImOrchestrator(identity.channel)?.adapter.im : undefined;
          if (notice && im)
            await im
              .sendText(identity.userId, notice, { threadTs: identity.scopeKey })
              .catch((error: unknown) =>
                log.warn('task move could not tell the IM chat', {
                  channel: identity.channel,
                  error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
                }),
              );
        },
      });
    if (hasOfficialBoundTask(sessionId)) found.push({ binding: { kind: 'bot-route' } });
  }
  return found;
}

export async function listTaskMoveBindings(sessionIds: string[]): Promise<TaskMoveBinding[]> {
  return (await find(sessionIds)).map((entry) => entry.binding);
}

export async function packTaskMoveBindings(
  sessionIds: string[],
  goalStatusForExport?: (goal: GoalStatusPayload) => MovedGoal['status'],
): Promise<{ bundle: TaskMoveBindingsBundle; basis: TaskMoveBindingBasis }> {
  const schedules = await boundSchedules(sessionIds);
  const goals: Array<{ sessionId: string; goal: GoalStatusPayload }> = [];
  for (const sessionId of sessionIds) {
    const goal = await liveGoal(sessionId);
    if (goal) goals.push({ sessionId, goal });
  }
  return packMoveBindings(schedules, goals, goalStatusForExport);
}

export type { MovedFolders } from './moveBindingsCore';

async function engineKindOf(sessionId: string) {
  const row = await getDbClient().queryOne<{ agentKind: string | null }>(
    'SELECT agent_kind AS agentKind FROM sessions WHERE id = ?',
    [sessionId],
  );
  const kind = row?.agentKind ?? 'cc';
  return kind === 'cc' ? ('claude-code' as const) : (kind as 'codex' | 'pi' | 'acp');
}

export async function restoreTaskMoveBindings(
  bundle: TaskMoveBindingsBundle,
  members: ReadonlyMap<string, MovedBindingTarget>,
): Promise<RestoredBindings> {
  const check = currentDeviceOperation();
  const restored: RestoredBindings = { schedules: [], goals: [] };
  const self = (() => {
    try {
      return getSelfDeviceId();
    } catch {
      return null;
    }
  })();
  for (const moved of bundle.schedules) {
    const target = members.get(moved.sessionId);
    if (!target?.folders || scheduleStayReason(moved.input)) continue;
    const { sessionId: targetSessionId, folders } = target;
    try {
      const input = movedScheduleInput(moved.input as Record<string, unknown>, targetSessionId, folders, self);
      check?.();
      await scheduleHostAccess.restoreMoved(input, {
        id: movedScheduleId(targetSessionId, moved.id),
        paused: moved.paused,
        ...(moved.pendingFireAt !== undefined ? { pendingFireAt: moved.pendingFireAt } : {}),
      });
      restored.schedules.push(moved.id);
    } catch (error) {
      check?.();
      log.warn('moved task could not set up an automation here', {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
  const goals = getGoalController();
  for (const moved of bundle.goals) {
    const sessionId = members.get(moved.sessionId)?.sessionId;
    if (!sessionId || !goals) continue;
    try {
      const now = Date.now();
      const agentKind = await engineKindOf(sessionId);
      check?.();
      const imported = await goals.importMovedGoal(movedGoalState(moved, sessionId, agentKind, now));
      const existing = imported ? null : await goals.getStatus(sessionId);
      if (imported || sameMovedGoal(existing, moved)) restored.goals.push(moved.sessionId);
    } catch (error) {
      check?.();
      log.warn('moved task could not set up its goal here', {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
  return restored;
}

export async function resumeMovedGoals(sessionIds: string[]): Promise<void> {
  const check = currentDeviceOperation();
  const goals = getGoalController();
  if (!goals) return;
  for (const sessionId of sessionIds) {
    try {
      const goal = await goals.getStatus(sessionId);
      if (goal?.status === 'paused' && goal.lastReason === MOVED_HERE_GOAL_REASON) {
        check?.();
        await goals.resumeGoal(sessionId, { auto: true });
      }
    } catch (error) {
      check?.();
      log.warn('moved task could not resume its goal', {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
}

export async function settleTaskMoveBindings(
  sessionIds: string[],
  restored: RestoredBindings | undefined,
  recorded: TaskMoveBindingBasis | undefined,
): Promise<{ moved: TaskMoveBinding[]; paused: TaskMoveBinding[] }> {
  const check = currentDeviceOperation();
  const moved: TaskMoveBinding[] = [];
  const paused: TaskMoveBinding[] = [];
  const schedulesThere = new Set(restored?.schedules ?? []);
  const goalsThere = new Set(restored?.goals ?? []);
  const basis = readTaskMoveBindingBasis(recorded);
  const members = new Set(sessionIds);
  const warn = (kind: string, error: unknown) =>
    log.warn('task move could not settle a binding', {
      kind,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  if (!basis && (recorded !== undefined || restored?.schedules.length || restored?.goals.length))
    log.warn('task move left automations and goals on this computer without a basis to check them');
  for (const item of basis?.schedules ?? []) {
    check?.();
    const there = !!item.binding.moves && schedulesThere.has(item.id);
    const settle = (fallback: boolean) => {
      let view: ReturnType<typeof movedScheduleSettle>['view'] = null;
      return scheduleHostAccess
        .settleMoved(item.id, (current) => {
          check?.();
          const verdict = movedScheduleSettle(current, item, there);
          view = verdict.view;
          if (!fallback || verdict.action !== 'delete') return verdict.action;
          return current?.status === 'active' ? 'pause' : 'keep';
        })
        .then(() => view);
    };
    let view: ReturnType<typeof movedScheduleSettle>['view'];
    try {
      view = await settle(false);
    } catch (error) {
      check?.();
      warn('schedule', error);
      if (!there) continue;
      try {
        view = await settle(true);
      } catch (fallbackError) {
        check?.();
        warn('schedule', fallbackError);
        continue;
      }
    }
    check?.();
    const { moves: _moves, ...stays } = item.binding;
    if (view === 'moved') moved.push(item.binding);
    else if (view === 'paused') paused.push(item.binding.moves ? { ...stays, reason: 'failed' } : stays);
  }
  const goals = getGoalController();
  for (const item of basis?.goals ?? []) {
    check?.();
    if (!members.has(item.sessionId) || !goals) continue;
    let matched = false;
    try {
      await goals.settleMovedGoal(
        item.sessionId,
        (state) => {
          check?.();
          matched = movedGoalMatches(state, item);
          return matched && state?.status !== 'paused' ? 'pause' : 'keep';
        },
        MOVED_AWAY_GOAL_REASON,
      );
    } catch (error) {
      check?.();
      warn('goal', error);
      continue;
    }
    check?.();
    if (!matched) continue;
    if (goalsThere.has(item.sessionId)) moved.push({ kind: 'goal', moves: true });
    else paused.push({ kind: 'goal', reason: 'failed' });
  }
  for (const entry of await find(sessionIds, check)) {
    check?.();
    const { binding } = entry;
    if (binding.kind === 'schedule' || binding.kind === 'goal') continue;
    try {
      await entry.pause?.();
      paused.push(binding);
    } catch (error) {
      check?.();
      warn(binding.kind, error);
    }
  }
  return { moved, paused };
}
