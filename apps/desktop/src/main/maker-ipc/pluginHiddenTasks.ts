import { and, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { pluginTaskRequests, sessions } from '../localDb/schema.js';
import type { PluginBackgroundTask } from '../../shared/pluginTasks.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const PLUGIN_BACKGROUND_TASK_LIST_LIMIT = 1000;

const OWNED_RECEIPT_SQL = sql`(json_valid(${pluginTaskRequests.payload})
  AND json_type(${pluginTaskRequests.payload}) = 'object'
  AND coalesce(json_type(${pluginTaskRequests.payload}, '$.ownershipRevoked'), 'null') != 'true')`;

export async function selectPluginHiddenTaskRows(
  db: DbClient,
  pluginId: string,
  options: { taskId?: string; limit?: number } = {},
): Promise<Array<{ taskId: string; title: string; status: string; updatedAt: number }>> {
  return db.drizzle
    .select({
      taskId: sessions.id,
      title: sessions.title,
      status: sessions.status,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .innerJoin(pluginTaskRequests, eq(pluginTaskRequests.id, sessions.id))
    .where(and(
      eq(pluginTaskRequests.pluginId, pluginId),
      eq(pluginTaskRequests.operation, 'create'),
      eq(sessions.source, 'plugin'),
      isNotNull(sessions.hiddenAt),
      ne(sessions.status, 'deleted'),
      options.taskId ? eq(sessions.id, options.taskId) : undefined,
      OWNED_RECEIPT_SQL,
    ))
    .orderBy(desc(sessions.updatedAt), desc(sessions.id))
    .limit(options.limit ?? PLUGIN_BACKGROUND_TASK_LIST_LIMIT);
}

export async function revealAllPluginHiddenTasks(
  db: DbClient,
  pluginId: string,
  reveal: (taskId: string) => Promise<unknown>,
  options: { batchSize?: number; maxBatches?: number } = {},
): Promise<void> {
  const batchSize = options.batchSize ?? PLUGIN_BACKGROUND_TASK_LIST_LIMIT;
  const maxBatches = options.maxBatches ?? 1000;
  const attempted = new Set<string>();
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await selectPluginHiddenTaskRows(db, pluginId, { limit: batchSize });
    if (rows.length === 0) return;
    for (const row of rows) {
      if (attempted.has(row.taskId)) {
        throw new Error(`Plugin background task ${row.taskId} is still hidden after reveal`);
      }
      attempted.add(row.taskId);
      await reveal(row.taskId);
    }
  }
  throw new Error(`Plugin background tasks still hidden after ${maxBatches} batches`);
}

export async function revokePluginTaskOwnership(db: DbClient, pluginId: string): Promise<void> {
  const table = pluginTaskRequests;
  await db.drizzle.update(table).set({
    payload: sql`json_set(CASE WHEN json_valid(${table.payload}) THEN CASE WHEN json_type(${table.payload}) = 'object' THEN ${table.payload} ELSE '{}' END ELSE '{}' END, '$.ownershipRevoked', json('true'))`,
    revision: sql`${table.revision} + 1`,
  }).where(and(eq(table.pluginId, pluginId), inArray(table.operation, ['create', 'imPermission'])));
}

export interface PluginBackgroundTaskDeps {
  currentDb(): DbClient | null;
  isInstalled(pluginId: string): boolean;
  isRunning(taskId: string): boolean;
  setHidden(input: {
    sessionId: string;
    hidden: boolean;
    db: DbClient;
    assertCurrent: () => void;
  }): Promise<boolean>;
}

function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-empty string`);
  }
  return value;
}

type BackgroundTaskReadDeps = Omit<PluginBackgroundTaskDeps, 'setHidden'>;

function requireDb(deps: BackgroundTaskReadDeps, pluginId: string): DbClient {
  const db = deps.currentDb();
  if (!db) throwIpcError('PRECONDITION_FAILED', 'Task storage is unavailable');
  if (!deps.isInstalled(pluginId)) throwIpcError('NOT_FOUND', 'Plugin is not installed');
  return db;
}

export async function listPluginBackgroundTasks(deps: BackgroundTaskReadDeps, rawPluginId: unknown): Promise<{ items: PluginBackgroundTask[] }> {
  const pluginId = requireId(rawPluginId, 'pluginId');
  const db = requireDb(deps, pluginId);
  const rows = await selectPluginHiddenTaskRows(db, pluginId);
  if (deps.currentDb() !== db) throwIpcError('PRECONDITION_FAILED', 'Account changed');
  return {
    items: rows.map((row) => ({
      taskId: row.taskId,
      title: row.title,
      status: row.status === 'archived' ? 'archived' : 'active',
      updatedAt: row.updatedAt,
      running: deps.isRunning(row.taskId),
    })),
  };
}

export function createPluginBackgroundTaskHandlers(deps: PluginBackgroundTaskDeps) {
  return {
    list: (id: unknown) => listPluginBackgroundTasks(deps, id),
    reveal: async (rawPluginId: unknown, rawTaskId: unknown): Promise<{ ok: true }> => {
      const pluginId = requireId(rawPluginId, 'pluginId');
      const taskId = requireId(rawTaskId, 'taskId');
      const db = requireDb(deps, pluginId);
      const [row] = await selectPluginHiddenTaskRows(db, pluginId, { taskId });
      if (!row) return { ok: true };
      await deps.setHidden({
        sessionId: taskId,
        hidden: false,
        db,
        assertCurrent: () => {
          if (deps.currentDb() !== db) throwIpcError('PRECONDITION_FAILED', 'Account changed');
        },
      });
      return { ok: true };
    },
  };
}
