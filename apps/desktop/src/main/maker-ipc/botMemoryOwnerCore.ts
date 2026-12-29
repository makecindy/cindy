import { eq } from 'drizzle-orm';
import { resolveMemoryScopeKey } from '@cindy/maker-core';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botProfiles } from '../localDb/schema.js';
import { readTeammateProjectMode } from './botWorkspaceRuntime.js';

export async function readBotMemoryOwner(
  botId: string, client: DbClient, assertCurrent: () => void,
  workspace: () => string | Promise<string>,
) {
  const [row] = await client.drizzle.select({ status: botProfiles.status, canonicalSessionId: botProfiles.canonicalSessionId })
    .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  assertCurrent();
  if (!row || row.status === 'deleting') return null;
  const project = await readTeammateProjectMode(botId, client);
  assertCurrent();
  const scopeKey = project ? await resolveMemoryScopeKey(await workspace()) : undefined;
  assertCurrent();
  return { canonicalSessionId: row.canonicalSessionId, assertCurrent, ...(scopeKey ? { scopeKey } : {}) };
}
