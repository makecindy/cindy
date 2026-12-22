import { createId } from '@paralleldrive/cuid2';
import type { DbClient } from '../localDb/client/DbClient.js';
import { messageCreateToRow } from '../localDb/mapper.js';
import type { messages } from '../localDb/schema.js';
import type { GoalEdit } from './goalEditCore.js';

export async function writeGoalEdit(client: DbClient, edit: GoalEdit, assertCurrent: () => void) {
  const { objective } = edit.normalized;
  let history: typeof messages.$inferSelect | null = null;
  if (objective !== undefined && objective !== edit.expected.objective) {
    const row = messageCreateToRow(createId(), edit.expected.sessionId, {
      clientId: edit.clientId, role: 'user', content: objective, agentMeta: { goalObjective: { updated: true } },
    }, edit.at);
    history = {
      ...row, role: 'user', clientId: edit.clientId, toolUseId: null, agentKind: null,
      agentMeta: row.agentMeta ?? null, rewindAt: null,
    };
  }
  const result = await client.tx('goal.edit', {
    edit, message: history && { ...history, guarded: false },
  }, undefined, assertCurrent);
  return { result, history };
}
