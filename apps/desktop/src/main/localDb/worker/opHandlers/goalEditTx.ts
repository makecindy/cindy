import type Database from 'better-sqlite3';
import type { GoalState } from '../../../goal-host/types.js';
import type { commitGoalEdit, GoalEdit } from '../../../goal-host/goalEditCore.js';
import type { MessageInsertArgs } from '../../client/tx/types.js';

export interface GoalEditArgs {
  edit: GoalEdit;
  message: MessageInsertArgs | null;
}

// All dependencies are passed explicitly because the inline worker embeds this function.
export function runGoalEditTransaction(
  db: Database.Database,
  { edit, message }: GoalEditArgs,
  commit: typeof commitGoalEdit,
  insert: (db: Database.Database, row: MessageInsertArgs) => { changes: number },
  check?: () => void,
) {
  return commit(edit, work => db.transaction(() => work({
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
  }))());
}
