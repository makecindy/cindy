import { eq } from 'drizzle-orm';

import type { PersistedSessionActivityFacts } from '../maker-ipc/sessionActivityReader.js';
import { getDbClient } from './client/current.js';
import { sessions } from './schema.js';

export async function readPersistedSessionActivityFacts(
  sessionId: string,
): Promise<PersistedSessionActivityFacts | null> {
  const [row] = await getDbClient()
    .drizzle.select({
      status: sessions.status,
      title: sessions.title,
      startedAt: sessions.activeTurnStartedAt,
      endedAt: sessions.lastTurnEndedAt,
      clearedAt: sessions.clearedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row ?? null;
}
