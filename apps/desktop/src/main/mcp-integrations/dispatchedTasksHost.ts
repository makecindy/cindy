import { stripStoredGoalVerdict } from '@cindy/maker-shared/goal-verdict';
import { GOAL_PREVIEW_SOURCE_SQL } from '../localDb/sessionListProjection.sql.js';
import type { DispatchedTaskHostRow, HistoryCursor } from '@cindy/mcps';
import { and, desc, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';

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
    sessionIds?: string[] | null;
    includeArchived: boolean;
    activeWithinMinutes: number | null;
    cursor?: HistoryCursor | null;
  }): Promise<{ ok: true; rows: DispatchedTaskHostRow[]; total: number; remaining: number }> => {
    const scopedSessionIds = args.sessionIds ?? null;
    if (scopedSessionIds !== null && scopedSessionIds.length === 0) {
      return { ok: true, rows: [], total: 0, remaining: 0 };
    }
    const now = deps.now?.() ?? Date.now();
    const db = getDbClient().drizzle;
    const activity = sql<number>`COALESCE(${sessions.lastActivityAt}, ${sessions.userSendAt}, ${sessions.updatedAt})`;
    const conditions: SQL[] = [
      sql`${sessions.createdBySession} IS NOT NULL`,
      sql`json_valid(${sessions.createdBySession})`,
      sql`json_extract(${sessions.createdBySession}, '$.kind') = 'session'`,
      sql`json_extract(${sessions.createdBySession}, '$.sessionId') = ${args.callerSessionId}`,
      sql`(json_extract(${sessions.createdBySession}, '$.deviceId') IS NULL OR TRIM(CAST(json_extract(${sessions.createdBySession}, '$.deviceId') AS TEXT)) = '')`,
      isNull(sessions.hiddenAt),
      or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker'))!,
      ne(sessions.status, 'deleted'),
    ];
    if (scopedSessionIds !== null) conditions.push(inArray(sessions.id, scopedSessionIds));
    if (!args.includeArchived) conditions.push(ne(sessions.status, 'archived'));
    if (args.activeWithinMinutes !== null) conditions.push(sql`${activity} >= ${now - args.activeWithinMinutes * 60_000}`);
    const baseWhere = and(...conditions);
    const [counted] = await db.select({ total: sql<number>`count(*)` }).from(sessions).where(baseWhere);
    const total = Number(counted?.total ?? 0);
    const cursor = args.cursor ?? null;
    const pageWhere = cursor
      ? and(
          baseWhere,
          or(
            sql`${activity} < ${cursor.createdAt}`,
            and(sql`${activity} = ${cursor.createdAt}`, lt(sessions.id, cursor.id)),
          )!,
        )
      : baseWhere;
    const remaining = cursor
      ? Number((await db.select({ total: sql<number>`count(*)` }).from(sessions).where(pageWhere))[0]?.total ?? 0)
      : total;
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
        goalPreviewSource: sql<string | null>`${sql.raw(GOAL_PREVIEW_SOURCE_SQL)}`,
        listPreviewRole: sessions.listPreviewRole,
      })
      .from(sessions)
      .where(pageWhere)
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
      const lastLine = row.listPreviewRole === 'assistant' && row.listPreview
        ? stripStoredGoalVerdict(row.listPreview, row.goalPreviewSource).trim() : row.listPreview;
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
        last_line: role && lastLine ? { role, text: lastLine } : null,
        ...(row.source === 'shared' ? { shared: true } : {}),
        activity_at_ms: Number(row.activityAt),
      };
    }));
    return { ok: true, rows: out, total, remaining };
  };
}
