import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  ALL_PRS_MERGED_FOLLOW_END_PREFIX,
  PR_MERGED_FOLLOW_END_PREFIX,
} from '@cindy/maker-shared/schedule-model';

type FailureAlias = 'failed' | 'schedule_runs';
type RunTable = FailureAlias | 'recovered';
type RecoveryRunAlias = 'recovered' | 'r';

export const publicSchedule = sql`schedules.source IS NOT 'bot'`;

export function quietPrecheckFailureSql(alias: RunTable) {
  const row = sql.raw(alias);
  return sql<number>`CASE WHEN ${row}.status = 'failed' AND json_valid(${row}.pre_run_hook_result)
    THEN json_type(${row}.pre_run_hook_result, '$.transientQuiet') IS 'true' ELSE 0 END`;
}

export const unreadTerminalRunWhere = () =>
  sql`schedule_runs.read_at IS NULL AND schedule_runs.status IN ('success', 'failed', 'aborted', 'interrupted')`;

export function mergedPrFollowEndedRunSql(alias: RecoveryRunAlias) {
  const row = sql.raw(alias);
  return sql`(${row}.status = 'skipped'
    AND (${row}.pre_run_hook_result IS NULL
      OR (json_valid(${row}.pre_run_hook_result)
        AND json_extract(${row}.pre_run_hook_result, '$.automationHost.hostOnly') = 1
        AND json_extract(${row}.pre_run_hook_result, '$.decision') = 'run'))
    AND ${row}.result_text IS NOT NULL
    AND (
      substr(${row}.result_text, 1, ${PR_MERGED_FOLLOW_END_PREFIX.length}) = ${PR_MERGED_FOLLOW_END_PREFIX}
      OR substr(${row}.result_text, 1, ${ALL_PRS_MERGED_FOLLOW_END_PREFIX.length}) = ${ALL_PRS_MERGED_FOLLOW_END_PREFIX}
    ))`;
}

function precheckSourceSql(alias: RunTable) {
  const row = sql.raw(alias);
  return sql`CASE
    WHEN CASE WHEN json_valid(${row}.pre_run_hook_result)
      THEN json_extract(${row}.pre_run_hook_result, '$.decision') END = 'block' THEN 'hook'
    WHEN substr(${row}.error_msg, 1, 12) = 'pre-run hook' THEN 'legacy'
  END`;
}

export function failureKindSql(alias: RunTable) {
  const row = sql.raw(alias);
  return sql<'precheck' | 'rate-limit' | 'execution'>`CASE ${precheckSourceSql(alias)}
    WHEN 'hook' THEN CASE WHEN lower(json_extract(${row}.pre_run_hook_result, '$.stderr')) LIKE '%rate limit%'
      THEN 'rate-limit' ELSE 'precheck' END
    WHEN 'legacy' THEN 'precheck'
    ELSE 'execution' END`;
}

export function healthyPrecheckSourceSql(alias: RecoveryRunAlias) {
  const row = sql.raw(alias);
  return sql`CASE
    WHEN ${mergedPrFollowEndedRunSql(alias)} THEN 'ended'
    WHEN ${row}.status IN ('skipped', 'failed') AND CASE WHEN json_valid(${row}.pre_run_hook_result)
      THEN json_extract(${row}.pre_run_hook_result, '$.checkSucceeded') = 1 ELSE 0 END
      THEN COALESCE(json_extract(${row}.pre_run_hook_result, '$.checkSource'), 'script')
  END`;
}

function failedPrecheckSourceSql(alias: RunTable) {
  const row = sql.raw(alias);
  return sql`CASE
    WHEN ${precheckSourceSql(alias)} IS NOT NULL THEN COALESCE(CASE WHEN json_valid(${row}.pre_run_hook_result)
      THEN json_extract(${row}.pre_run_hook_result, '$.checkSource') END, 'script')
    WHEN ${row}.status = 'failed' AND (${row}.pre_run_hook_result IS NULL
      OR (json_valid(${row}.pre_run_hook_result)
        AND json_extract(${row}.pre_run_hook_result, '$.automationHost.hostOnly') = 1
        AND json_extract(${row}.pre_run_hook_result, '$.decision') = 'run')) THEN CASE
      WHEN ${row}.error_msg LIKE 'Stopped by plugin "%'
        OR (${row}.error_msg LIKE 'Plugin "%'
          AND ${row}.error_msg LIKE '%" was unavailable or did not answer; handled by this task''s failure setting')
        THEN 'plugin'
      WHEN ${row}.error_msg IN ('PR status lookup is unavailable on this host', 'PR_VERIFICATION_FAILED')
        OR substr(${row}.error_msg, 1, ${'PR_VERIFICATION_FAILED: '.length}) = 'PR_VERIFICATION_FAILED: ' THEN 'pr-status'
    END
    WHEN ${row}.status = 'interrupted' AND ${row}.error_msg = 'app restarted'
      AND (${row}.session_id IS NULL OR trim(${row}.session_id) = '')
      AND (${row}.pre_run_hook_result IS NULL
        OR (json_valid(${row}.pre_run_hook_result)
          AND json_extract(${row}.pre_run_hook_result, '$.automationHost.hostOnly') = 1
          AND json_extract(${row}.pre_run_hook_result, '$.decision') = 'run'))
      AND ${row}.cost_attribution = 'unavailable' THEN 'any'
  END`;
}

export function failureRecoveredSql(alias: FailureAlias) {
  return settledByLaterRunSql(alias);
}

export function failureRecoveredOrSupersededSql(alias: FailureAlias, recoveredIsCandidate: SQL) {
  return settledByLaterRunSql(alias, sql`OR ((${recoveredIsCandidate}) AND NOT ${quietPrecheckFailureSql('recovered')}
        AND ${failedPrecheckSourceSql('recovered')} IS ${failedPrecheckSourceSql(alias)})`);
}

function settledByLaterRunSql(alias: FailureAlias, orSuperseded = sql``) {
  const row = sql.raw(alias);
  return sql<boolean>`CASE WHEN ${row}.status IN ('failed', 'interrupted') THEN EXISTS (
    SELECT 1 FROM schedule_runs AS recovered
    WHERE recovered.schedule_id = ${row}.schedule_id
      AND recovered.fired_at >= ${row}.fired_at
      AND (recovered.fired_at > ${row}.fired_at
        OR (recovered.fired_at = ${row}.fired_at AND recovered.id > ${row}.id))
      AND (recovered.status = 'success' OR CASE ${healthyPrecheckSourceSql('recovered')}
        WHEN 'ended' THEN ${failedPrecheckSourceSql(alias)} IS NOT NULL
        WHEN 'script' THEN ${failedPrecheckSourceSql(alias)} IN ('script', 'any')
        WHEN 'plugin' THEN ${failedPrecheckSourceSql(alias)} IN ('plugin', 'any')
        WHEN 'pr-status' THEN ${failedPrecheckSourceSql(alias)} IN ('pr-status', 'any')
        ELSE 0
      END ${orSuperseded})
  ) ELSE 0 END`;
}

const publicRuns = sql`FROM schedule_runs JOIN schedules ON schedules.id = schedule_runs.schedule_id
  WHERE ${publicSchedule}`;

const recentUnreadSource = sql`FROM visible_schedules CROSS JOIN schedule_runs
  WHERE schedule_runs.schedule_id = visible_schedules.id AND ${unreadTerminalRunWhere()}`;
const recentUnreadLimit = sql`LIMIT 200`;

export const recentUnreadRunIds = sql`(
  WITH visible_schedules(id) AS MATERIALIZED (
    SELECT schedules.id FROM schedules WHERE ${publicSchedule}
  ), recent_times AS (
    SELECT schedule_runs.fired_at ${recentUnreadSource}
    ORDER BY schedule_runs.fired_at DESC ${recentUnreadLimit}
  )
  SELECT schedule_runs.id ${recentUnreadSource}
    AND schedule_runs.fired_at >= (SELECT min(fired_at) FROM recent_times)
  ORDER BY schedule_runs.fired_at DESC, schedule_runs.id DESC ${recentUnreadLimit}
)`;

export function latestUnresolvedFailureId(sessionId: SQLWrapper, kind: 'failed' | 'failed-or-interrupted' = 'failed-or-interrupted') {
  const statuses = kind === 'failed' ? sql`('failed')` : sql`('failed', 'interrupted')`;
  return sql`(SELECT failed.id FROM schedule_runs AS failed
    WHERE failed.session_id = ${sessionId} AND failed.status IN ${statuses}
      AND NOT ${quietPrecheckFailureSql('failed')}
      AND NOT ${failureRecoveredOrSupersededSql('failed', sql`recovered.status IN ${statuses} AND recovered.session_id = failed.session_id`)}
    ORDER BY failed.fired_at DESC, failed.id DESC LIMIT 1)`;
}

function hasSidebarUnread(status: 'failed' | 'interrupted' | 'success') {
  const alwaysIncludedId = status === 'success'
    ? sql`latest.run_id`
    : latestUnresolvedFailureId(sql`latest.session_id`, status === 'failed' ? 'failed' : 'failed-or-interrupted');
  const eligible = status === 'success'
    ? sql`schedule_runs.status = 'success'`
    : sql`schedule_runs.status = ${status} AND NOT ${quietPrecheckFailureSql('schedule_runs')}
      AND NOT ${failureRecoveredOrSupersededSql('schedule_runs', sql`recovered.status = ${status}
        AND recovered.session_id = schedule_runs.session_id AND recovered.read_at IS NULL`)}`;
  return sql`EXISTS (SELECT 1 FROM (
    SELECT schedule_runs.id ${publicRuns} AND schedule_runs.session_id = latest.session_id
      AND (schedule_runs.read_at IS NULL OR (schedule_runs.read_at = 0 AND schedule_runs.id = ${alwaysIncludedId}))
      AND ${eligible}
    ORDER BY schedule_runs.fired_at DESC, schedule_runs.id DESC LIMIT 1
  ) AS candidate WHERE CASE WHEN candidate.id = ${alwaysIncludedId} THEN 1
    ELSE candidate.id IN (SELECT id FROM recent) END)`;
}

export const scheduleUnreadSessionStatus = sql<'error' | 'done' | null>`(
  WITH recent(id) AS MATERIALIZED ${recentUnreadRunIds}
  SELECT CASE
    WHEN ${hasSidebarUnread('failed')} OR ${hasSidebarUnread('interrupted')} THEN 'error'
    WHEN ${hasSidebarUnread('success')} THEN 'done'
  END
  FROM schedule_session_latest_runs AS latest WHERE latest.session_id = sessions.id
)`;
