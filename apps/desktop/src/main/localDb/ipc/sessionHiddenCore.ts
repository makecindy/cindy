import { and, eq, isNotNull, isNull, ne } from 'drizzle-orm';
import type { DbClient } from '../client/DbClient.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../client/current.js';
import { sessions } from '../schema.js';
import { noteSessionHidden } from '../sessionFlagRegistry.js';

export interface SetSessionHiddenInput {
  sessionId: string;
  hidden: boolean;
  db?: DbClient;
  assertCurrent?: () => void;
  now?: number;
}

export function createSetSessionHidden(
  publish: (sessionId: string, hidden: boolean, time: string, status: string) => void,
) {
  return async function setSessionHidden(input: SetSessionHiddenInput): Promise<boolean> {
    const client = input.db ?? getDbClient();
    const now = input.now ?? Date.now();
    input.assertCurrent?.();
    const updated = await client.drizzle
      .update(sessions)
      .set(input.hidden ? { hiddenAt: now } : { hiddenAt: null, updatedAt: now })
      .where(and(
        eq(sessions.id, input.sessionId),
        ne(sessions.status, 'deleted'),
        input.hidden ? isNull(sessions.hiddenAt) : isNotNull(sessions.hiddenAt),
      ))
      .returning({ id: sessions.id, status: sessions.status });
    if (!updated.length) return false;
    noteSessionHidden(input.sessionId, input.hidden, client);
    if (getCurrentDbClientSnapshot()?.client !== client) return true;
    const iso = new Date(now).toISOString();
    publish(input.sessionId, input.hidden, iso, updated[0]!.status);
    return true;
  };
}
