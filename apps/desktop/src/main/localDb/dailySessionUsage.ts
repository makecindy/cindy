import { and, gte, inArray, ne, or, sql } from 'drizzle-orm';

import { auxiliaryUsageReceipts, dailySessionUsage, sessions } from './schema.js';
import { localDayKey } from './dailySpend.js';
import { getDbClient } from './client/current.js';

export interface DailySessionUsageRow {
  day: string;
  sessionId: string;
  tokens: number;
  auxiliaryTokens?: number;
}

export interface UsageTaskMeta {
  sessionId: string;
  title: string;
  model: string;
  providerId: string | null;
  source?: string | null;
  contextTokens: number;
  contextWindow: number;
  lastActiveAt: number;
}

export async function incrementDailySessionUsage(
  sessionId: string,
  tokens: number,
  ts: number = Date.now(),
): Promise<void> {
  const delta = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (!sessionId || delta === 0) return;
  await getDbClient()
    .drizzle.insert(dailySessionUsage)
    .values({ day: localDayKey(ts), sessionId, tokens: delta, updatedAt: ts })
    .onConflictDoUpdate({
      target: [dailySessionUsage.day, dailySessionUsage.sessionId],
      set: { tokens: sql`${dailySessionUsage.tokens} + ${delta}`, updatedAt: ts },
    })
    .run();
}

export async function getUsageTaskMeta(client = getDbClient()): Promise<UsageTaskMeta[]> {
  const db = client.drizzle;
  const rows = await db
    .select({
      sessionId: sessions.id,
      title: sessions.title,
      model: sessions.model,
      providerId: sessions.providerId,
      source: sessions.source,
      contextTokens: sessions.contextTokens,
      contextWindow: sessions.contextWindow,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(
      and(
        ne(sessions.status, 'deleted'),
        or(
          inArray(
            sessions.id,
            db.selectDistinct({ id: dailySessionUsage.sessionId }).from(dailySessionUsage),
          ),
          inArray(
            sessions.id,
            db
              .selectDistinct({ id: auxiliaryUsageReceipts.sessionId })
              .from(auxiliaryUsageReceipts),
          ),
        ),
      ),
    )
    .all();
  return rows.map((row) => ({
    sessionId: row.sessionId,
    title: row.title,
    model: row.model,
    providerId: row.providerId ?? null,
    source: row.source ?? null,
    contextTokens: row.contextTokens ?? 0,
    contextWindow: row.contextWindow ?? 0,
    lastActiveAt: Math.max(row.userSendAt ?? 0, row.updatedAt),
  }));
}

export async function getSessionUsageSince(
  sinceDay: string,
): Promise<{ rows: DailySessionUsageRow[]; tasks: UsageTaskMeta[] }> {
  const client = getDbClient();
  const db = client.drizzle;
  const rows = await db
    .select({
      day: dailySessionUsage.day,
      sessionId: dailySessionUsage.sessionId,
      tokens: dailySessionUsage.tokens,
    })
    .from(dailySessionUsage)
    .innerJoin(sessions, sql`${sessions.id} = ${dailySessionUsage.sessionId}`)
    .where(and(gte(dailySessionUsage.day, sinceDay), ne(sessions.status, 'deleted')))
    .all();
  const auxiliary = await client.query<DailySessionUsageRow>(
    `
    SELECT r.day, r.session_id AS sessionId,
      SUM(COALESCE(r.input_tokens, 0) + COALESCE(r.output_tokens, 0)
        + COALESCE(r.cache_read_tokens, 0) + COALESCE(r.cache_create_tokens, 0)) AS tokens
    FROM auxiliary_usage_receipts r JOIN sessions s ON s.id = r.session_id
    WHERE r.day >= ? AND s.status != 'deleted' GROUP BY r.day, r.session_id`,
    [sinceDay],
  );
  const totals = new Map<string, DailySessionUsageRow>();
  const allRows: DailySessionUsageRow[] = [...rows, ...auxiliary.map(row => ({ ...row, auxiliaryTokens: row.tokens }))];
  for (const row of allRows) {
    const key = `${row.day}\0${row.sessionId}`;
    const current = totals.get(key);
    if (current) {
      current.tokens += row.tokens;
      if (row.auxiliaryTokens !== undefined) current.auxiliaryTokens = (current.auxiliaryTokens ?? 0) + row.auxiliaryTokens;
    }
    else totals.set(key, { ...row });
  }
  return {
    rows: [...totals.values()].filter((row) => row.tokens > 0),
    tasks: await getUsageTaskMeta(client),
  };
}
