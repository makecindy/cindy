import { inArray } from 'drizzle-orm';
import { getDbClient } from './client/current.js';
import { sessions } from './schema.js';

export async function listLocalPinnedSessionIds(ids: readonly string[]): Promise<Set<string>> {
  const db = getDbClient().drizzle;
  const owned = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const rows = await db.select({ id: sessions.id }).from(sessions)
      .where(inArray(sessions.id, ids.slice(offset, offset + 500)));
    for (const row of rows) owned.add(row.id);
  }
  return owned;
}
