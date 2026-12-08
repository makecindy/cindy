import type { DispatchedTaskHostRow } from '@cindy/mcps';
import { and, desc, ne, sql, type SQL } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import type { PersistedSessionActivityFacts } from '../localDb/sessionActivityFacts.js';
import { sessions } from '../localDb/schema.js';
import { fallbackDigestPhase, formatPrStatuses } from './taskDigest.js';

export const DISPATCHED_TASKS_HOST_LIMIT = 31;

type ActivityReader = (sessionId: string) => Promise<{
  phase: string;
  currentTurnActive?: boolean;
  interactionKind?: string;
  lastActivityAtMs: number | null;
}>;

type CachedPr = Array<{
  ref: { provider?: 'github' | 'gitlab'; host?: string; owner?: string; repo: string; prNumber: number };
  status?: Parameters<typeof formatPrStatuses>[0][number];
}>;

export interface DispatchedTasksHostDeps {
  createActivityReader(persisted: ReadonlyMap<string, PersistedSessionActivityFacts>): ActivityReader;
  readCachedPrs(sessionId: string): Promise<CachedPr>;
  now?: () => number;
}

function prLine(entries: CachedPr): string | null {
  if (entries.length === 0) return null;
  return entries
    .map(({ ref, status }) => status
      ? formatPrStatuses([status])
      : ref.provider === 'gitlab'
        ? `MR ${ref.host}/${ref.owner ? `${ref.owner}/` : ''}${ref.repo}!${ref.prNumber}`
        : `PR ${ref.repo}#${ref.prNumber}`)
    .filter(Boolean)
    .join('；') || null;
}

export function createDispatchedTasksReader(deps: DispatchedTasksHostDeps) {
  return async (args: {
    callerSessionId: string;
    includeArchived: boolean;
    activeWithinMinutes: number | null;
  }): Promise<{ ok: true; rows: DispatchedTaskHostRow[]; total: number }> => {
    const now = deps.now?.() ?? Date.now();
    const db = getDbClient().drizzle;
    const activity = sql<number>`COALESCE(${sessions.lastActivityAt}, ${sessions.userSendAt}, ${sessions.updatedAt})`;
    const conditions: SQL[] = [
      sql`${sessions.createdBySession} IS NOT NULL`,
      sql`json_valid(${sessions.createdBySession})`,
      sql`json_extract(${sessions.createdBySession}, '$.sessionId') = ${args.callerSessionId}`,
      ne(sessions.status, 'deleted'),
    ];
    if (!args.includeArchived) conditions.push(ne(sessions.status, 'archived'));
    if (args.activeWithinMinutes !== null) conditions.push(sql`${activity} >= ${now - args.activeWithinMinutes * 60_000}`);
    const where = and(...conditions);
    const [counted] = await db.select({ total: sql<number>`count(*)` }).from(sessions).where(where);
    const rows = await db
      .select({
        id: sessions.id,
        title: sessions.title,
        status: sessions.status,
        source: sessions.source,
        startedAt: sessions.activeTurnStartedAt,
        endedAt: sessions.lastTurnEndedAt,
        clearedAt: sessions.clearedAt,
        activityAt: activity,
        listPreview: sessions.listPreview,
        listPreviewRole: sessions.listPreviewRole,
      })
      .from(sessions)
      .where(where)
      .orderBy(desc(activity), desc(sessions.id))
      .limit(DISPATCHED_TASKS_HOST_LIMIT);
    const read = deps.createActivityReader(new Map(rows.map((row) => [row.id, {
      status: row.status,
      title: row.title,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      clearedAt: row.clearedAt,
    }])));
    const out = await Promise.all(rows.map(async (row): Promise<DispatchedTaskHostRow> => {
      const [snapshot, prs] = await Promise.all([
        read(row.id).catch(() => null),
        deps.readCachedPrs(row.id).catch((): CachedPr => []),
      ]);
      const lastAt = snapshot?.lastActivityAtMs ?? row.activityAt ?? null;
      const role = row.listPreviewRole === 'assistant' ? 'assistant' : row.listPreviewRole === 'user' ? 'user' : null;
      return {
        session_id: row.id,
        title: row.title ?? '',
        archived: row.status === 'archived',
        phase: fallbackDigestPhase(snapshot
          ? {
            phase: String(snapshot.phase),
            currentTurnActive: snapshot.currentTurnActive,
            interactionKind: snapshot.interactionKind ?? null,
          }
          : null),
        idle_minutes: typeof lastAt === 'number' && Number.isFinite(lastAt)
          ? Math.max(0, Math.floor((now - lastAt) / 60_000))
          : null,
        pr: prLine(prs),
        last_line: role && row.listPreview ? { role, text: row.listPreview } : null,
        ...(row.source === 'shared' ? { shared: true } : {}),
      };
    }));
    return { ok: true, rows: out, total: Number(counted?.total ?? out.length) };
  };
}
