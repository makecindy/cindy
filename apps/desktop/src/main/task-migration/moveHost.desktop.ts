import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { getDbClient } from '../localDb/client/current';
import { createMessage } from '../localDb/ipc/messages';
import { broadcastSessionPatched } from '../localDb/ipc/sessions';
import {
  continueMovedTask,
  onSessionDispatchIdle,
  stopSessionTurnExplicitly,
} from '../maker-ipc/register';
import { getControllerName, getLocalDeviceDisplayName } from '../device-link';
import { getGoalController } from '../goal-host';
import { getMakerIfReady } from '../maker-host';
import { isOwnerBoundaryPending, ownerGeneration } from '../ownerContext';
import {
  listTaskMoveBindings,
  packTaskMoveBindings,
  restoreTaskMoveBindings,
  resumeMovedGoals,
  settleTaskMoveBindings,
} from './moveBindings';
import { readTaskMoveState } from './moveFence';
import type { MovedGoal } from './moveBindingsBundle';
import { setTaskMoveHost } from './service';

/**
 * Whether the user wrote to any of these tasks after `since`: their own words from this computer,
 * a phone, or an IM chat. Host-written input (automations, other tasks, Orca reports, hidden
 * continuations, automatic resumes) does not count: it is not the user choosing to stay.
 */
async function hasInputSince(sessionIds: string[], since: number): Promise<boolean> {
  if (!sessionIds.length) return false;
  const row = await getDbClient().queryOne<{ found: number }>(
    `SELECT 1 AS found FROM messages
      WHERE session_id IN (${sessionIds.map(() => '?').join(',')})
        AND role = 'user' AND created_at > ? AND rewind_at IS NULL
        AND instr(content, ?) NOT IN (1, 2)
        AND (agent_meta IS NULL OR NOT json_valid(agent_meta)
          OR (json_extract(agent_meta, '$.origin') IS NULL
            AND json_extract(agent_meta, '$.autoResume') IS NULL))
      LIMIT 1`,
    [...sessionIds, since, UI_ACTION_TRIGGER_PREFIX],
  );
  return !!row;
}

type RunningGoalSnapshot = Pick<MovedGoal, 'startedAt' | 'objective'> & {
  status: 'active' | 'usageLimited';
};

/** Connects the copy service to the rest of the app for moves; bootstrap calls it once. */
export function installTaskMoveHost(): void {
  const stoppedGoals = new Map<
    string,
    { moveId: string; generation: number; goal: Promise<RunningGoalSnapshot | null> }
  >();
  setTaskMoveHost({
    onIdle: onSessionDispatchIdle,
    stopTurn: async (sessionId, moveId) => {
      const generation = ownerGeneration();
      const stillOwned = () => !isOwnerBoundaryPending() && ownerGeneration() === generation;
      if (!stillOwned()) return;
      const goal = (async (): Promise<RunningGoalSnapshot | null> => {
        const controller = getGoalController();
        const before = await controller?.getStatus(sessionId).catch(() => null);
        if (!stillOwned()) return null;
        await stopSessionTurnExplicitly(sessionId, { keepQueue: true, stillOwned });
        if (before?.status !== 'active' && before?.status !== 'usageLimited') return null;
        if (!stillOwned() || getGoalController() !== controller) return null;
        const paused = await controller?.getStatus(sessionId).catch(() => null);
        if (
          !stillOwned() ||
          getGoalController() !== controller ||
          paused?.status !== 'paused' ||
          paused.lastReason !== 'paused: stopped by user' ||
          paused.startedAt !== before.startedAt ||
          paused.objective !== before.objective
        )
          return null;
        return { startedAt: before.startedAt, objective: before.objective, status: before.status };
      })();
      const snapshot = { moveId, generation, goal };
      stoppedGoals.set(sessionId, snapshot);
      let preserved = false;
      try {
        preserved = (await goal) !== null;
      } finally {
        if (!preserved && stoppedGoals.get(sessionId) === snapshot) {
          stoppedGoals.delete(sessionId);
        }
      }
    },
    hasInputSince,
    continueTask: continueMovedTask,
    writeDivider: async (sessionId, clientId, divider) => {
      await createMessage(sessionId, {
        clientId,
        role: 'assistant',
        content: '',
        agentMeta: { taskMove: divider },
      });
    },
    bindings: {
      list: listTaskMoveBindings,
      pack: async (sessionIds, moveId) => {
        const generation = ownerGeneration();
        const bySession = new Map(
          await Promise.all(
            sessionIds.map(async (id) => {
              const snapshot = stoppedGoals.get(id);
              const before =
                snapshot && snapshot.moveId === moveId && snapshot.generation === generation
                  ? await snapshot.goal.catch(() => null)
                  : null;
              return [id, before] as const;
            }),
          ),
        );
        const bundle = await packTaskMoveBindings(sessionIds);
        if (isOwnerBoundaryPending() || ownerGeneration() !== generation) return bundle;
        return {
          ...bundle,
          goals: bundle.goals.map((goal) => {
            const prior = bySession.get(goal.sessionId);
            return goal.status === 'paused' &&
              prior?.startedAt === goal.startedAt &&
              prior.objective === goal.objective
              ? { ...goal, status: prior.status }
              : goal;
          }),
        };
      },
      restore: restoreTaskMoveBindings,
      settle: settleTaskMoveBindings,
      resumeGoals: resumeMovedGoals,
    },
    patched: (sessionId) => {
      let taskMove: ReturnType<typeof readTaskMoveState> = null;
      try {
        taskMove = readTaskMoveState(sessionId);
        if (taskMove?.state !== 'moving') stoppedGoals.delete(sessionId);
      } catch {
        /* An unreadable journal fences nothing (moveFence.ts). */
      }
      broadcastSessionPatched(sessionId, { taskMove });
    },
    closeRuntime: async (sessionId) => {
      await getMakerIfReady()?.closeSession(sessionId, 'requested');
    },
    deviceName: getControllerName,
    selfName: getLocalDeviceDisplayName,
  });
}
