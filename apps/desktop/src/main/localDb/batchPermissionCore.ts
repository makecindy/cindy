import { fastModeToStorage } from '@cindy/maker-shared';
import type { BatchPermissionExpectation } from '../../shared/batchPermission.js';
import { SESSION_TURN_LEASE_CLIENT_ID_PREFIX } from './sessionTurnLeaseKey.js';

export function batchPermissionCheck(id: string, expected: BatchPermissionExpectation) {
  return {
    sql: `SELECT 1 FROM sessions WHERE id = ? AND status = 'active'
      AND agent_kind = ? AND model = ? AND provider_id IS ? AND effort = ? AND fast_mode = ?
      AND permission_mode = ? AND active_turn_started_at IS ?
      AND (active_turn_started_at IS NULL OR active_turn_started_at <= last_turn_ended_at)
      AND agent_device_id IS NULL AND remote_host_id IS NULL AND scheduled_model_baseline IS NULL
      AND pending_model_choice IS NULL AND source NOT IN ('bot', 'plugin-page') AND orca_role IS NOT 'worker'
      AND NOT EXISTS (
        SELECT 1 FROM agent_input_queue_snapshots AS queue WHERE queue.session_id = sessions.id
          AND CASE
            WHEN NOT json_valid(queue.payload) THEN 1
            WHEN json_type(queue.payload) <> 'array' THEN 1
            WHEN json_array_length(queue.payload) = 0 THEN 0
            WHEN json_array_length(queue.payload) = 1
              AND json_extract(queue.payload, '$[0].type') = 'orca-report-stop'
              AND json_extract(queue.payload, '$[0].version') = 1
              AND (SELECT count(*) FROM json_each(queue.payload, '$[0]')) = 2 THEN 0
            ELSE 1
          END
      )
      AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = sessions.id AND client_id LIKE ?)
      AND NOT EXISTS (SELECT 1 FROM bot_session_links WHERE session_id = sessions.id AND archived_at IS NULL)`,
    params: [id, expected.agentKind, expected.model, expected.providerId, expected.effort,
      fastModeToStorage(expected.fastMode), expected.permissionMode, expected.activeTurnStartedAt,
      `${SESSION_TURN_LEASE_CLIENT_ID_PREFIX}%`],
  };
}
