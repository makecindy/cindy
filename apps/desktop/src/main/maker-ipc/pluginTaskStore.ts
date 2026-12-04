import { and, asc, eq, gt, or, getTableColumns, sql } from 'drizzle-orm';
import type { UpdatePluginPageTask } from '@cindy/plugin-protocol';
import { PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS } from '../../shared/pluginTasks.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { pluginTaskRequests, sessions } from '../localDb/schema.js';
import type { PluginPageBinding, PluginTaskReceipt, PluginTaskStore } from './pluginTaskService.js';
import { PluginTaskError } from './pluginTaskService.js';
import { revokePluginTaskOwnership } from './pluginHiddenTasks.js';
import { isValidGhostSourceStateArchiveId } from '../cindy-brain/ghostInstallReceipt.js';
import {
  pluginSessionActivityClearKeys,
  pluginSessionCustomGitCleanupScope,
} from '../cindy-brain/pluginSessionInstallationKey.js';
import { openSession } from '../localDb/sessionOpening.js';

export async function openPluginPageSession(
  db: DbClient,
  receipt: PluginTaskReceipt,
  title: string,
  assertCurrent: () => void,
): Promise<void> {
  await openSession({ id: receipt.id, body: { title }, source: 'plugin-page', assertCurrent }, async (row, assertOwner) => {
    const receiptInsert = db.drizzle.insert(pluginTaskRequests).values(receipt).toSQL();
    const sessionInsert = db.drizzle.insert(sessions).values(row).toSQL();
    assertOwner();
    // The Desktop Drizzle proxy wraps toSQL() results. Send the data fields
    // in plain objects so the database worker can clone the transaction.
    await db.tx('pluginTasks.createPage', {
      receipt: { sql: receiptInsert.sql, params: receiptInsert.params },
      session: { sql: sessionInsert.sql, params: sessionInsert.params },
    });
  });
}

export async function updatePluginPageSession(
  db: DbClient, taskId: string, patch: Omit<UpdatePluginPageTask, 'taskId' | 'unread'>,
  assertCurrent: () => void, owner: PluginPageBinding & { pluginId: string },
) {
  const { pluginId, viewId, sourceKey } = owner;
  assertCurrent();
  const result = await db.tx('pluginTasks.updatePage', { ...patch, taskId, pluginId, viewId, sourceKey });
  if (!result) throw new PluginTaskError('TASK_NOT_FOUND', 'Task not found');
  assertCurrent();
  return result;
}

/** Idle is the existing wire value for no plugin-reported activity. */
export async function clearPluginPageActivity(db: DbClient, pluginId: string, sourceKey: string) {
  const keys = pluginSessionActivityClearKeys(sourceKey);
  const customGitScope = pluginSessionCustomGitCleanupScope(sourceKey);
  const table = pluginTaskRequests;
  const keyExpr = sql`json_extract(${table.payload}, '$.sourceKey')`;
  const keyMatch = customGitScope
    ? sql`(
        ${keyExpr} IN (${sql.join(keys.map(key => sql`${key}`), sql`, `)})
        OR (
          json_type(${table.payload}, '$.sourceKey') = 'text'
          AND json_valid(${keyExpr})
          AND json_type(${keyExpr}) = 'array'
          AND json_extract(${keyExpr}, '$[1]') IS ${customGitScope.namespace}
          AND json_extract(${keyExpr}, '$[2]') = ${customGitScope.marketPluginId}
          AND json_extract(${keyExpr}, '$[3]') = ${customGitScope.configSourceKey}
          AND (
            (
              json_array_length(${keyExpr}) = 5
              AND json_extract(${keyExpr}, '$[0]') = 'market-installation'
              AND json_type(${keyExpr}, '$[4]') = 'text'
            )
            OR (
              json_array_length(${keyExpr}) = 6
              AND json_extract(${keyExpr}, '$[0]') = 'market'
              AND json_type(${keyExpr}, '$[4]') = 'text'
              AND json_type(${keyExpr}, '$[5]') = 'text'
            )
          )
        )
      )`
    : sql`${keyExpr} IN (${sql.join(keys.map(key => sql`${key}`), sql`, `)})`;
  return db.drizzle.update(table).set({ payload: sql`json_set(${table.payload}, '$.phase', 'idle')` }).where(and(
    eq(table.pluginId, pluginId),
    eq(table.operation, 'createPage'),
    sql`CASE WHEN json_valid(${table.payload}) THEN
      ${keyMatch}
      AND json_extract(${table.payload}, '$.phase') IN ('running', 'needs-interaction', 'completed', 'error') ELSE 0 END`,
    sql`EXISTS (SELECT 1 FROM sessions s WHERE s.id = ${table.id}
      AND s.source = 'plugin-page' AND s.status <> 'deleted')`,
  )).returning({ id: table.id });
}

/**
 * Idempotently reset active task-page phases relocated to a committed source-change
 * archive instance. Guarded to dedicated archive IDs so live plugins are never touched.
 */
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

/** Captures the DB handle once, so a delayed operation never switches accounts. */
export function createPluginTaskStore(db: DbClient): PluginTaskStore {
  const table = pluginTaskRequests;
  return {
    get: async (id) => {
      // Do not transfer oversized legacy payloads to Main for each Auto action.
      const [row] = await db.drizzle.select({ ...getTableColumns(table),
        payload: sql<string>`CASE WHEN length(${table.payload}) <= ${PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS} THEN ${table.payload} ELSE NULL END`,
      }).from(table).where(eq(table.id, id)).limit(1);
      if (row && (typeof row.payload !== 'string' || row.payload.length > PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS))
        throw new PluginTaskError('INVALID_REQUEST', 'Task receipt exceeds the supported size');
      return row;
    },
    find: async (pluginId, operation, targetId, requestKey) =>
      (
        await db.drizzle
          .select()
          .from(table)
          .where(
            and(
              eq(table.pluginId, pluginId),
              eq(table.operation, operation as PluginTaskReceipt['operation']),
              eq(table.targetId, targetId),
              eq(table.requestKey, requestKey),
            ),
          )
          .limit(1)
      )[0],
    list: async (pluginId, operation, targetId, after, limit) => {
      const scope = and(
        eq(table.pluginId, pluginId),
        eq(table.operation, operation as 'create' | 'send'),
        targetId === null ? undefined : eq(table.targetId, targetId),
      );
      // Keep the existing opaque receipt-ID cursor, resolving its ordering key
      // within the same plugin and target without loading its payload.
      const [cursor] = after ? await db.drizzle.select({ createdAt: table.createdAt })
        .from(table).where(and(scope, eq(table.id, after))).limit(1) : [];
      if (after && !cursor) throw new PluginTaskError('INVALID_REQUEST', 'Invalid task cursor');
      return db.drizzle
        .select({
          ...getTableColumns(table),
          // Keep valid creation plans inside SQLite. Project only revocation
          // (including malformed receipts), never the potentially large plan.
          payload: operation === 'create' ? sql<string>`CASE WHEN json_valid(${table.payload}) THEN CASE WHEN json_type(${table.payload}) = 'object' AND coalesce(json_type(${table.payload}, '$.ownershipRevoked'), 'null') != 'true' THEN '' ELSE '{"ownershipRevoked":true}' END ELSE '{"ownershipRevoked":true}' END` : table.payload,
        })
        .from(table)
        .where(
          and(
            scope,
            cursor ? or(gt(table.createdAt, cursor.createdAt),
              and(eq(table.createdAt, cursor.createdAt), gt(table.id, after))) : undefined,
          ),
        )
        .orderBy(asc(table.createdAt), asc(table.id))
        .limit(limit);
    },
    forSession: (taskId) =>
      db.drizzle
        .select()
        .from(table)
        .where(and(eq(table.operation, 'send'), eq(table.targetId, taskId))),
    findRemoteFollowUp: async (targetId, deliveryKey) => {
      // A follow-up's target always has its original create receipt. Uninstall retains it and
      // relocation moves all receipts together. Use its partition key, never its live permissions.
      const partition = db.drizzle.select({ pluginId: table.pluginId }).from(table)
        .where(and(eq(table.id, targetId), eq(table.operation, 'create')));
      const [prior] = await db.drizzle.select({ id: table.id, pluginId: table.pluginId }).from(table)
        .where(and(eq(table.pluginId, partition), eq(table.operation, 'send'), eq(table.targetId, targetId),
          eq(table.requestKey, deliveryKey), eq(table.fingerprint, ''))).limit(1);
      return prior;
    },
    followUpLinks: (openedTaskId) =>
      db.drizzle
        .select()
        .from(table)
        .where(and(eq(table.operation, 'followUp'), eq(table.targetId, openedTaskId)))
        .orderBy(asc(table.createdAt), asc(table.id)),
    insert: async (row) => {
      await db.drizzle.insert(table).values(row);
    },
    discardUncreated: async (row) => {
      // The caller proves INSERT never started; retain any changed/revoked
      // receipt or raw Session row, even one hidden by the task view.
      await db.drizzle.delete(table).where(and(
        eq(table.id, row.id), eq(table.pluginId, row.pluginId),
        eq(table.operation, row.operation), eq(table.revision, row.revision),
        sql`NOT EXISTS (SELECT 1 FROM ${sessions} WHERE ${sessions.id} = ${row.id})`,
      ));
    },
    relocatePlugin: async (from, to) => {
      if (from === to) return;
      await db.drizzle.update(table).set({
        pluginId: to, revision: sql`${table.revision} + 1`,
      }).where(eq(table.pluginId, from));
    },
    revokePlugin: pluginId => revokePluginTaskOwnership(db, pluginId),
    save: async (row) => {
      const result = await db.drizzle
        .update(table)
        .set({ payload: row.payload, revision: row.revision + 1 })
        .where(and(eq(table.id, row.id), eq(table.revision, row.revision)))
        .returning({ id: table.id });
      if (!result.length) throw new Error('Plugin task receipt revision conflict');
    },
  };
}
