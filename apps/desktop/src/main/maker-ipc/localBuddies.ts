import { inArray } from 'drizzle-orm';

import { companionHomes } from '../companion-cloud/homes.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles } from '../localDb/schema.js';

export async function localBuddies(): Promise<Array<{ id: string; name: string }>> {
  const rows = await getDbClient().drizzle.select({ id: botProfiles.id, name: botProfiles.displayName }).from(botProfiles)
    .where(inArray(botProfiles.status, ['active', 'paused']));
  const elsewhere = new Set(companionHomes.snapshot().demotedBotIds);
  return rows.filter(({ id }) => !elsewhere.has(id));
}
