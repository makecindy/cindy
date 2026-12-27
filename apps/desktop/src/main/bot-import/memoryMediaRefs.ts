import { removeRefs } from '../cindy-media/ledger.js';
import type { DbClient } from '../localDb/client/DbClient.js';

export const companionMemoryReference = (botId: string) => ({ refKind: 'import' as const, refId: `companion-memory:${botId}` });

export async function removeCompanionMemoryReferences(botId: string, db: DbClient['drizzle'], assertOwner: () => void): Promise<void> {
  assertOwner();
  await removeRefs(companionMemoryReference(botId), db);
  assertOwner();
}
