import type { PluginUsageSummary } from '../../shared/pluginUsage.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface PluginUsageHistoryItem {
  subjectId: string;
  ghostId: string;
  displayName: string;
  sourceKind: string;
}

export function usageHistoryId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value))
    throwIpcError('INVALID_PARAMS', 'Invalid history id');
  return value;
}

export function readUsageHistory(db: DbClient) {
  return db.query<PluginUsageHistoryItem>(
    'SELECT id AS subjectId,ghost_id AS ghostId,display_name AS displayName,source_kind AS sourceKind FROM plugin_usage_subjects ORDER BY recording_started_at DESC,id',
  );
}

export async function readUsageHistorySummary(db: DbClient, subjectId: string, deviceName: string, until: number): Promise<PluginUsageSummary | null> {
  type Counts = Pick<PluginUsageSummary, 'recordingStartedAt' | 'lastUsedAt' | 'callsLast7Days' | 'totalCalls'>;
  const rows = await db.query<Counts & { sessionId: string | null; title: string; taskLastUsedAt: number }>(
    `WITH counts AS (
       SELECT s.recording_started_at AS recordingStartedAt, MAX(e.occurred_at) AS lastUsedAt,
         COUNT(e.call_id) AS totalCalls,
         COALESCE(SUM(CASE WHEN e.occurred_at>=? AND e.occurred_at<? THEN 1 ELSE 0 END),0) AS callsLast7Days
       FROM plugin_usage_subjects s LEFT JOIN plugin_usage_events e
         ON e.subject_id=s.id AND e.entry_kind IN ('tool','execution')
       WHERE s.id=? GROUP BY s.id
     ), recent AS (
       SELECT t.id AS sessionId,t.title,MAX(e.occurred_at) AS taskLastUsedAt
       FROM plugin_usage_events e JOIN sessions t ON t.id=e.session_id
       WHERE e.subject_id=? AND e.entry_kind IN ('tool','execution') AND t.status<>'deleted'
       GROUP BY t.id ORDER BY taskLastUsedAt DESC,t.id LIMIT 3
     )
     SELECT counts.*, recent.* FROM counts LEFT JOIN recent ON TRUE
     ORDER BY recent.taskLastUsedAt DESC,recent.sessionId`,
    [until - 168 * 60 * 60 * 1000, until, subjectId, subjectId],
  );
  if (!rows.length) return null;
  const { recordingStartedAt, lastUsedAt, totalCalls, callsLast7Days } = rows[0];
  const recentTasks = rows.flatMap(({ sessionId, title, taskLastUsedAt }) =>
    sessionId === null ? [] : [{ sessionId, title, lastUsedAt: taskLastUsedAt }]);
  return { subjectId, deviceName, until, recordingStartedAt, lastUsedAt, totalCalls, callsLast7Days, recentTasks };
}
