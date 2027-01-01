import { inArray } from 'drizzle-orm';
import { normalizeDbAgentKind } from '../../shared/agentKindConversion';
import type { ContextWindowSession } from '../../shared/sessionContextWindow';
import type { SessionReference } from '../../shared/sessionReference.js';
import type { DbClient } from './client/DbClient';
import { withSyncReadBatch } from '../readBatchScope.js';
import { sessions } from './schema';
import { projectSessionReadResult, selectImAttachedSessionIds, selectSessionsByIds } from './sessionQueries';

export function readSessionBatch(db: DbClient['drizzle'], ids: readonly string[]) {
  return Promise.all([selectSessionsByIds(db, ids, true, true), selectImAttachedSessionIds(db, ids)]);
}

export function projectSessionBatch(
  [rows, attachedIds]: Awaited<ReturnType<typeof readSessionBatch>>,
  resolveContextWindow?: (session: ContextWindowSession) => number | null,
) {
  return withSyncReadBatch(() =>
    rows.map((row) => {
      const projected = projectSessionReadResult(row, resolveContextWindow);
      return {
        ...projected,
        ...(row.clearedAt != null && !projected.runtimeLastRouteChange ? { runtimeLastRouteChange: null } : {}),
        imAttached: attachedIds.has(row.id),
      };
    }),
  );
}

export async function readProjectedSession(
  db: DbClient['drizzle'],
  id: string,
  resolveContextWindow?: (session: ContextWindowSession) => number | null,
) {
  return projectSessionBatch(await readSessionBatch(db, [id]), resolveContextWindow)[0] ?? null;
}

export async function resolveSessionReferences(
  db: DbClient['drizzle'], sessionIds: readonly string[],
): Promise<SessionReference[]> {
  const rows = await db
    .select({
      id: sessions.id,
      status: sessions.status,
      title: sessions.title,
      agentKind: sessions.agentKind,
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(inArray(sessions.id, [...sessionIds]));
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  return sessionIds.map((sessionId): SessionReference => {
    const row = rowsById.get(sessionId);
    if (!row) return { sessionId, state: 'missing' };
    return {
      sessionId,
      state: row.status === 'deleted' ? 'deleted' : 'available',
      status: row.status,
      title: row.title,
      agentKind: normalizeDbAgentKind(row.agentKind),
      agentDeviceId: row.agentDeviceId && !row.remoteHostId ? row.agentDeviceId : null,
    };
  });
}
