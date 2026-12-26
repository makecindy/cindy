import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { AutoRunTiming } from '@cindy/maker-shared/live-task-priority';
import type { DbClient } from './client/DbClient.js';
import { failureRecoveredSql, latestUnresolvedFailureId, quietPrecheckFailureSql } from '../scheduler-host/scheduleUnread.js';
import { schedules } from './schema.js';

export async function queryAutoRunTimings(
  db: DbClient['drizzle'],
  sessionId?: string,
): Promise<Map<string, AutoRunTiming[]>> {
  const rows = await db
    .select({ targetSessionId: schedules.targetSessionId, nextFireAt: schedules.nextFireAt })
    .from(schedules)
    .where(and(
      eq(schedules.status, 'active'),
      eq(schedules.manual, false),
      sql`${latestUnresolvedFailureId(schedules.targetSessionId)} IS NULL`,
      sql`NOT EXISTS (SELECT 1 FROM schedule_runs AS failed
        WHERE failed.schedule_id = ${schedules.id} AND failed.status IN ('failed', 'interrupted')
          AND NOT ${quietPrecheckFailureSql('failed')}
          AND NOT ${failureRecoveredSql('failed')})`,
      sessionId ? eq(schedules.targetSessionId, sessionId) : isNotNull(schedules.targetSessionId),
    ));
  const timings = new Map<string, AutoRunTiming[]>();
  for (const { targetSessionId, nextFireAt } of rows) {
    if (!targetSessionId) continue;
    timings.set(targetSessionId, [...(timings.get(targetSessionId) ?? []), { nextFireAt }]);
  }
  return timings;
}
