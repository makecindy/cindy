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
import { getMakerIfReady } from '../maker-host';
import {
  listTaskMoveBindings,
  packTaskMoveBindings,
  restoreTaskMoveBindings,
  resumeMovedGoals,
  settleTaskMoveBindings,
} from './moveBindings';
import { readTaskMoveState } from './moveFence';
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

/** Connects the copy service to the rest of the app for moves; bootstrap calls it once. */
export function installTaskMoveHost(): void {
  setTaskMoveHost({
    onIdle: onSessionDispatchIdle,
    stopTurn: (sessionId) => stopSessionTurnExplicitly(sessionId, { keepQueue: true }),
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
      pack: packTaskMoveBindings,
      restore: restoreTaskMoveBindings,
      settle: settleTaskMoveBindings,
      resumeGoals: resumeMovedGoals,
    },
    patched: (sessionId) => {
      let taskMove: ReturnType<typeof readTaskMoveState> = null;
      try {
        taskMove = readTaskMoveState(sessionId);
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
