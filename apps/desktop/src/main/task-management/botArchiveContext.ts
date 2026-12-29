import { getDbClient } from '../localDb/client/current.js';
import {
  createdSessionIds,
  readTaskResponsibilities,
} from '../maker-ipc/botTaskResponsibility.js';
import { ownerScopedPath } from '../ownerContext.js';
import { isHandoffTakenOverByMessages } from './eligibility.js';

export async function loadBotCreatedIds(): Promise<ReadonlySet<string>> {
  const result = new Set<string>();
  let root: string;
  try {
    root = ownerScopedPath();
  } catch {
    return result;
  }
  const bots = await getDbClient()
    .query<{ id: string }>("SELECT id FROM bot_profiles WHERE status = 'active'")
    .catch(() => []);
  for (const bot of bots) {
    try {
      const records = await readTaskResponsibilities(root, bot.id);
      for (const id of createdSessionIds(records)) result.add(id);
    } catch {
      continue;
    }
  }
  return result;
}

export async function isHandoffTakenOverByUser(sessionId: string): Promise<boolean> {
  const rows = await getDbClient().query<{ agentMeta: string | null }>(
    "SELECT agent_meta AS agentMeta FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL ORDER BY created_at ASC, rowid ASC",
    [sessionId],
  );
  return isHandoffTakenOverByMessages(rows);
}
