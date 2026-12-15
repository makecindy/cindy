import Database from 'better-sqlite3';

import {
  DB_SLIMMING_MAX_PROJECTS,
  DB_SLIMMING_MAX_WORKING_DIR_LENGTH,
  isDbSlimmingWorkingDirList,
  type DbSlimmingProjectSummary,
} from '../../shared/localDbMaintenance';
import { resolveBetterSqliteNativeBinding } from './betterSqliteFactory.js';
import type { DbSlimmingScanRequest, ScanAggregateRow } from './dbSlimmingProcessProtocol.js';
import {
  assertDbSlimmingTargetCriteria,
  DB_SLIMMING_AUTOMATION_SESSION_SQL,
  dbSlimmingSessionPredicate,
  dbSlimmingSqlQuery,
  dbSlimmingTargetCompanionFilter,
  dbSlimmingTargetFilter,
  type DbSlimmingSqlQuery,
} from './dbSlimmingTargets.js';

const SCAN_COUNT_FIELDS = [
  'activeTaskCount',
  'deletedTaskCount',
  'archivedTaskCount',
  'automationTaskCount',
  'protectedCompanionTaskCount',
  'messageCount',
  'estimatedMessageBytes',
] as const;

export function readDbSlimmingScan({
  dbFilePath, ...criteria
}: DbSlimmingScanRequest): ScanAggregateRow {
  const query = dbSlimmingScanQuery(criteria);
  const db = new Database(dbFilePath, {
    readonly: true,
    fileMustExist: true,
    nativeBinding: resolveBetterSqliteNativeBinding(),
  });
  try {
    const row = parseDbSlimmingScanRow(db.prepare(query.sql).get(query.params));
    if (!row) throw new Error('database slimming scan returned an invalid row');
    return row;
  } finally {
    db.close();
  }
}

export function dbSlimmingScanQuery(input: unknown): DbSlimmingSqlQuery {
  const criteria = assertDbSlimmingTargetCriteria(input);
  const target = dbSlimmingTargetFilter(criteria);
  const companions = dbSlimmingTargetCompanionFilter(criteria);
  const protectedCompanionCountSql = criteria.includeCompanionTasks
    ? '0'
    : `(SELECT COUNT(*)
              FROM sessions s
             WHERE ${dbSlimmingSessionPredicate(criteria, { companions: 'only', projects: 'filter' })})`;
  const projectCandidates = dbSlimmingSessionPredicate(criteria, { companions, projects: 'ignore' });
  return dbSlimmingSqlQuery(
    `WITH target_sessions AS (
           ${target.sql}
         )
         SELECT
           (SELECT COUNT(*) FROM target_sessions WHERE status = 'active') AS activeTaskCount,
           (SELECT COUNT(*) FROM target_sessions WHERE status = 'deleted') AS deletedTaskCount,
           (SELECT COUNT(*) FROM target_sessions WHERE status = 'archived') AS archivedTaskCount,
           (SELECT COUNT(*)
              FROM target_sessions target
              JOIN sessions s ON s.id = target.id
             WHERE ${DB_SLIMMING_AUTOMATION_SESSION_SQL}) AS automationTaskCount,
           ${protectedCompanionCountSql} AS protectedCompanionTaskCount,
           (SELECT COUNT(*)
              FROM messages message
              JOIN target_sessions target ON target.id = message.session_id) AS messageCount,
           (SELECT COALESCE(SUM(
                     length(CAST(message.id AS BLOB)) +
                     length(CAST(message.client_id AS BLOB)) +
                     length(CAST(message.role AS BLOB)) +
                     length(CAST(message.content AS BLOB)) +
                     COALESCE(length(CAST(message.tool_use_id AS BLOB)), 0) +
                     COALESCE(length(CAST(message.agent_meta AS BLOB)), 0) +
                     COALESCE(length(CAST(message.agent_kind AS BLOB)), 0)
                   ), 0)
              FROM messages message
              JOIN target_sessions target ON target.id = message.session_id) AS estimatedMessageBytes,
           (SELECT json_group_array(json_object(
                     'workingDir', project.working_dir,
                     'taskCount', project.task_count,
                     'messageCount', project.message_count
                   ))
              FROM (
                SELECT s.working_dir AS working_dir,
                       COUNT(*) AS task_count,
                       SUM((SELECT COUNT(*) FROM messages message WHERE message.session_id = s.id)) AS message_count
                  FROM sessions s
                 WHERE ${projectCandidates}
                   AND s.working_dir IS NOT NULL
                   AND s.working_dir != ''
                 GROUP BY s.working_dir
                 ORDER BY message_count DESC, task_count DESC, working_dir ASC
                 LIMIT @projectLimit
              ) project) AS projectsJson`,
    criteria,
    { projectLimit: DB_SLIMMING_MAX_PROJECTS },
  );
}

export function parseDbSlimmingScanRow(raw: unknown): ScanAggregateRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.projectsJson !== 'string') return null;
  let projects: unknown;
  try {
    projects = JSON.parse(row.projectsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(projects)) return null;
  const candidate = {
    activeTaskCount: row.activeTaskCount,
    deletedTaskCount: row.deletedTaskCount,
    archivedTaskCount: row.archivedTaskCount,
    automationTaskCount: row.automationTaskCount,
    protectedCompanionTaskCount: row.protectedCompanionTaskCount,
    messageCount: row.messageCount,
    estimatedMessageBytes: row.estimatedMessageBytes,
    projects: projects.filter((project: unknown) => !hasOverlongWorkingDir(project)),
  };
  if (!isDbSlimmingScanAggregateRow(candidate)) return null;
  return { ...candidate, projects: [...candidate.projects].sort(compareProjects) };
}

export function isDbSlimmingScanAggregateRow(value: unknown): value is ScanAggregateRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    SCAN_COUNT_FIELDS.every((field) => isCount(row[field])) &&
    Array.isArray(row.projects) &&
    row.projects.length <= DB_SLIMMING_MAX_PROJECTS &&
    row.projects.every(isProjectSummary)
  );
}

function hasOverlongWorkingDir(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { workingDir } = value as { workingDir?: unknown };
  return typeof workingDir === 'string' && workingDir.length > DB_SLIMMING_MAX_WORKING_DIR_LENGTH;
}

function isProjectSummary(value: unknown): value is DbSlimmingProjectSummary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const project = value as Record<string, unknown>;
  return (
    isDbSlimmingWorkingDirList([project.workingDir]) &&
    isCount(project.taskCount) &&
    isCount(project.messageCount)
  );
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function compareProjects(left: DbSlimmingProjectSummary, right: DbSlimmingProjectSummary): number {
  if (left.messageCount !== right.messageCount) return right.messageCount - left.messageCount;
  if (left.taskCount !== right.taskCount) return right.taskCount - left.taskCount;
  if (left.workingDir === right.workingDir) return 0;
  return left.workingDir < right.workingDir ? -1 : 1;
}
