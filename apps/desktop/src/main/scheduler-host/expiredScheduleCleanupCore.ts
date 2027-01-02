import { sql } from 'drizzle-orm';
import { schedules } from '../localDb/schema.js';
import type { SchedulerDrizzleDb } from './storage.js';

export async function deleteExpiredScheduleBatch(
  db: SchedulerDrizzleDb,
  cutoff: number,
  limit: number,
  excludeIds: readonly string[],
): Promise<string[]> {
  if (!Number.isSafeInteger(cutoff) || cutoff <= 0 || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const deleted = await db.delete(schedules).where(sql`${schedules.id} IN (
    SELECT s.id FROM schedules AS s
    WHERE s.status = 'expired' AND s.next_fire_at IS NULL
      AND COALESCE(s.source, 'user') = 'user' AND s.project_config_id IS NULL
      AND max(s.created_at, s.updated_at, COALESCE(s.expire_at, 0),
        COALESCE(s.last_fired_at, 0), COALESCE(s.last_finished_at, 0)) <= ${cutoff}
      AND s.id NOT IN (SELECT value FROM json_each(${JSON.stringify(excludeIds)}))
      AND NOT EXISTS (
        SELECT 1 FROM schedule_runs AS r WHERE r.schedule_id = s.id AND (
          r.status = 'running' OR r.finished_at IS NULL
          OR r.fired_at > ${cutoff} OR r.finished_at > ${cutoff}
          OR (r.status IN ('failed', 'interrupted', 'aborted') AND COALESCE(r.read_at, 0) <= 0)
          OR (r.status = 'failed' AND r.id LIKE 'once-missed-%')
        )
      )
    LIMIT ${limit}
  )`).returning({ id: schedules.id });
  return deleted.map(row => row.id);
}
