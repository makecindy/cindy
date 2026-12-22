import { and, eq, sql } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { pluginTaskRequests } from '../localDb/schema.js';
import { isValidGhostSourceStateArchiveId } from '../cindy-brain/ghostInstallReceipt.js';

export async function clearArchivedPluginPageActivity(db: DbClient, archivePluginId: string) {
  if (!isValidGhostSourceStateArchiveId(archivePluginId)) return [];
  const table = pluginTaskRequests;
  return db.drizzle.update(table).set({ payload: sql`json_set(${table.payload}, '$.phase', 'idle')` }).where(and(
    eq(table.pluginId, archivePluginId),
    eq(table.operation, 'createPage'),
    sql`CASE WHEN json_valid(${table.payload}) THEN
      json_extract(${table.payload}, '$.phase') IN ('running', 'needs-interaction', 'completed', 'error') ELSE 0 END`,
    sql`EXISTS (SELECT 1 FROM sessions s WHERE s.id = ${table.id}
      AND s.source = 'plugin-page' AND s.status <> 'deleted')`,
  )).returning({ id: table.id });
}

export async function relocatePluginTaskOwnership(db: DbClient, from: string, to: string) {
  if (from === to) return;
  const table = pluginTaskRequests;
  await db.drizzle.update(table).set({
    pluginId: to, revision: sql`${table.revision} + 1`,
  }).where(eq(table.pluginId, from));
}
