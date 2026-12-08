import { and, eq } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current';
import { mediaRefs } from '../localDb/schema';
import type { LedgerDb } from './ledger.js';

function defaultDb(): LedgerDb {
  return getDbClient().drizzle;
}

export async function chatAttachmentOrigin(
  hash: string,
  db: LedgerDb = defaultDb(),
): Promise<'user' | 'tool' | null> {
  const rows = await db
    .select({ originKind: mediaRefs.originKind })
    .from(mediaRefs)
    .where(and(eq(mediaRefs.hash, hash), eq(mediaRefs.refKind, 'session-attachment')))
    .all();
  if (rows.length === 0) return null;
  if (rows.some((r) => r.originKind === 'user' || r.originKind == null)) return 'user';
  return 'tool';
}
