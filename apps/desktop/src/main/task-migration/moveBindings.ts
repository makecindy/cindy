import type { TaskMoveBinding } from '@cindy/device-link';
import { getDbClient } from '../localDb/client/current';
import { scheduleHostAccess, pauseScheduleClearingUnread } from '../maker-ipc/schedule';
import { getGoalController } from '../goal-host';
import { TERMINAL_GOAL_STATUSES } from '../goal-host/types';
import { bindingStore, executeDetach } from '../im/binding';
import { hasOfficialBoundTask } from '../hook-control/taskCards';
import { closeSharedTaskForTask } from '../device-link/sharedTaskRuntime';
import { createLogger } from '../logger';

const log = createLogger('task-migration');

/**
 * What keeps acting on a task from this computer, and would act on a moved (read-only) copy:
 * automations, a goal, a shared link, an IM conversation or bot route. A move does not take
 * them along (v1); it pauses them here and the user sets them up again on the new computer.
 */
interface Found {
  binding: TaskMoveBinding;
  /** Stops it acting on this copy; absent when the input fence is the only stop. */
  pause?: () => Promise<unknown>;
}

async function find(sessionIds: string[]): Promise<Found[]> {
  const found: Found[] = [];
  const ids = new Set(sessionIds);
  const schedules = await scheduleHostAccess.list().catch(() => []);
  for (const schedule of schedules) {
    if (!schedule.targetSessionId || !ids.has(schedule.targetSessionId)) continue;
    if (schedule.status !== 'active') continue;
    found.push({
      binding: { kind: 'schedule', ...(schedule.name ? { name: schedule.name } : {}) },
      // A teammate's automation belongs to that teammate; the input fence stops it here.
      ...(schedule.source === 'bot' ? {} : { pause: () => pauseScheduleClearingUnread(schedule.id) }),
    });
  }
  const db = getDbClient();
  for (const sessionId of sessionIds) {
    const goal = await getGoalController()?.getStatus(sessionId).catch(() => null);
    if (goal && goal.status !== 'paused' && !TERMINAL_GOAL_STATUSES.has(goal.status))
      found.push({
        binding: { kind: 'goal' },
        pause: () =>
          getGoalController()?.pauseGoal(sessionId, 'paused: task moved to another computer') ??
          Promise.resolve(),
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
        pause: () => executeDetach(identity, 'desktop-revoke'),
      });
    if (hasOfficialBoundTask(sessionId)) found.push({ binding: { kind: 'bot-route' } });
  }
  return found;
}

export async function listTaskMoveBindings(sessionIds: string[]): Promise<TaskMoveBinding[]> {
  return (await find(sessionIds)).map((entry) => entry.binding);
}

/** Pauses each binding it can; one failure never stops the others or the move. */
export async function pauseTaskMoveBindings(sessionIds: string[]): Promise<TaskMoveBinding[]> {
  const paused: TaskMoveBinding[] = [];
  for (const entry of await find(sessionIds)) {
    try {
      await entry.pause?.();
      paused.push(entry.binding);
    } catch (error) {
      log.warn('task move could not pause a binding', {
        kind: entry.binding.kind,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
    }
  }
  return paused;
}
