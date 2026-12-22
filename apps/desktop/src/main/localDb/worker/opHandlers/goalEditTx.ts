import type Database from 'better-sqlite3';
import type { GoalState } from '../../../goal-host/types.js';
import type { commitGoalEdit, GoalEdit } from '../../../goal-host/goalEditCore.js';
import type { MessageInsertArgs } from '../../client/tx/types.js';

export interface GoalEditArgs {
  admission?: { port: import('node:worker_threads').MessagePort; decision: Int32Array };
  edit: GoalEdit;
  message: MessageInsertArgs | null;
}

export function runGoalEditTransaction(
  db: Database.Database,
  { edit, message, admission }: GoalEditArgs,
  commit: typeof commitGoalEdit,
  insert: (db: Database.Database, row: MessageInsertArgs) => { changes: number },
  check?: () => void,
) {
  return commit(edit, work => db.transaction(() => {
    const result = work({
      read: id => db.prepare(`SELECT session_id AS sessionId, objective, status, budget_tokens AS budgetTokens,
        max_turns AS maxTurns, no_progress_limit AS noProgressLimit, turns_used AS turnsUsed,
        tokens_used AS tokensUsed, no_progress_streak AS noProgressStreak, usage_reset_at AS usageResetAt,
        network_first_failed_at AS networkFirstFailedAt, network_online_attempts AS networkOnlineAttempts,
        last_reason AS lastReason, agent_kind AS agentKind, started_at AS startedAt, updated_at AS updatedAt
        FROM session_goals WHERE session_id = ?`).get(id) as GoalState | undefined ?? null,
      write(state) {
        db.prepare(`UPDATE session_goals SET objective = ?, status = ?, budget_tokens = ?, max_turns = ?,
          no_progress_limit = ?, last_reason = ?, updated_at = ? WHERE session_id = ?`).run(
          state.objective, state.status, state.budgetTokens, state.maxTurns, state.noProgressLimit,
          state.lastReason, state.updatedAt, state.sessionId,
        );
      },
      insertUpdatedObjective(id, clientId) {
        if (!message || message.sessionId !== id || message.clientId !== clientId || insert(db, message).changes !== 1) {
          throw new Error('Goal edit history could not be written');
        }
      },
      assertWritable() { check?.(); },
    });
    if (admission) {
      admission.port.postMessage('before-commit');
      Atomics.wait(admission.decision, 0, 0, 5000);
      if (Atomics.load(admission.decision, 0) !== 1) throw new Error('Goal edit commit was not authorized');
    }
    return result;
  }).immediate());
}
